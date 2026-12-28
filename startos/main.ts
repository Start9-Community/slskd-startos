import { FileHelper, T } from '@start9labs/start-sdk'
import { mkdir } from 'fs/promises'
import { configIni } from './fileModels/config.ini'
import { SlskdYml, slskdYml } from './fileModels/slskd.yml'
import { storeJson } from './fileModels/store.json'
import { lidarrStatus, soulseekStatus } from './health'
import { i18n } from './i18n'
import { sdk } from './sdk'
import {
  adminUsername,
  appDir,
  bridgeOnly,
  conflicts,
  downloadLayout,
  downloadPlace,
  FileManager,
  fileManagers,
  fileManagerTitles,
  lidarrHostId,
  lidarrPort,
  localhostOnly,
  peerHostId,
  peerPort,
  Place,
  sharedVolumePath,
  sharePlace,
  soularrDataDir,
  uiPort,
} from './utils'

// Signals stop the running pass at once instead of after the interval.
const soularrLoop = `trap 'kill "$child" 2>/dev/null; exit 0' TERM INT
while :; do
  python -u /app/soularr.py & child=$!
  wait "$child"
  sleep "$SOULARR_INTERVAL" & child=$!
  wait "$child"
done`

const pyBool = (value: boolean) => (value ? 'True' : 'False')

type Folder = {
  place: Place
  grant: T.GrantedSharedVolume | null
  dir: string
  storage: string
}

/** Null when the folder is on a shared volume slskd has no access to. */
function locate(place: Place, grants: T.GrantedSharedVolume[]): Folder | null {
  const inside = (root: string) =>
    place.folder ? `${root}/${place.folder}` : root
  if (place.source !== 'volume') {
    return {
      place,
      grant: null,
      dir: inside(fileManagers[place.source].mountpoint),
      storage: fileManagerTitles[place.source],
    }
  }
  const grant = grants.find(({ id }) => id === place.volumeId)
  return grant
    ? {
        place,
        grant,
        dir: inside(sharedVolumePath(grant.name)),
        storage: grant.name,
      }
    : null
}

type Mounts = ReturnType<typeof sdk.Mounts.of>

function storageRoot(folder: Folder): string {
  if (folder.place.source !== 'volume') {
    return fileManagers[folder.place.source].mountpoint
  }
  if (!folder.grant) throw new Error('Shared volume grant is missing')
  return sharedVolumePath(folder.grant.name)
}

function mountStorage(
  mounts: Mounts,
  place: Place,
  options: { mountpoint: string; subpath: string | null; readonly: boolean },
): Mounts {
  return place.source === 'volume'
    ? mounts.mountSharedVolume({ id: place.volumeId, ...options })
    : mounts.mountDependency({
        dependencyId: place.source,
        volumeId: 'data',
        ...options,
      })
}

function mountDownload(
  mounts: Mounts,
  folder: Folder,
  layout: ReturnType<typeof downloadLayout>,
): Mounts {
  return mountStorage(mounts, folder.place, {
    mountpoint: layout.mountpoint,
    subpath: layout.subpath,
    readonly: false,
  })
}

async function findFolder(
  effects: T.Effects,
  { place }: Folder,
): Promise<'found' | 'missing' | 'offline'> {
  const mountpoint = '/check'
  const onVolume = place.source === 'volume'
  // A read-only mount of a missing subpath fails rather than creating it.
  return sdk.SubContainer.withTemp(
    effects,
    { imageId: 'slskd' },
    onVolume
      ? sdk.Mounts.of()
      : mountStorage(sdk.Mounts.of(), place, {
          mountpoint,
          subpath: place.folder,
          readonly: true,
        }),
    'share-check',
    async (sub) => {
      if (!onVolume) return 'found' as const
      const outcome = await sub.tryMountSharedVolume({
        id: place.volumeId,
        mountpoint,
        subpath: place.folder || null,
        readonly: true,
      })
      return outcome.kind === 'mounted' ? 'found' : 'offline'
    },
  ).catch(() => 'missing' as const)
}

function fileManagerInstalled(effects: T.Effects, fileManager: FileManager) {
  return sdk.getServiceManifest(effects, fileManager, (m) => m !== null).const()
}

type Sharing =
  | { kind: 'ready' | 'offline'; folder: Folder; message: string }
  | { kind: 'blocked'; message: string }

async function resolveSharing(
  effects: T.Effects,
  place: Place | null,
  download: Place,
  grants: T.GrantedSharedVolume[],
): Promise<Sharing | null> {
  if (!place) return null
  const folder = locate(place, grants)
  if (!folder) {
    return {
      kind: 'blocked',
      message: i18n(
        'slskd no longer has access to the shared volume that holds the shared folder, so nothing is shared. Give it access again in StartOS, or choose another location in Shared Folder.',
      ),
    }
  }
  if (conflicts(download, place)) {
    return {
      kind: 'blocked',
      message: i18n(
        'The shared folder cannot be the download folder, or inside it or around it.',
      ),
    }
  }
  const status =
    place.source !== 'volume' &&
    !(await fileManagerInstalled(effects, place.source))
      ? 'missing'
      : await findFolder(effects, folder)
  switch (status) {
    case 'found':
      return {
        kind: 'ready',
        folder,
        message: i18n('Sharing ${folder}, read-only', {
          folder: place.folder || folder.storage,
        }),
      }
    case 'offline':
      return {
        kind: 'offline',
        folder,
        message: i18n(
          '${volume} is not available, so nothing is shared. Sharing resumes once the volume is available again.',
          { volume: folder.storage },
        ),
      }
    case 'missing':
      return {
        kind: 'blocked',
        message: i18n(
          '${folder} was not found in ${fileManager}, so nothing is shared. Create it, then restart slskd.',
          {
            folder: place.folder || folder.storage,
            fileManager: folder.storage,
          },
        ),
      }
  }
}

// StartOS creates a missing folder in a file manager when it mounts it, but not on a shared volume.
async function createVolumeFolder(
  effects: T.Effects,
  id: string,
  folder: string,
): Promise<'ready' | 'offline' | 'failed'> {
  const mountpoint = '/volume'
  return sdk.SubContainer.withTemp(
    effects,
    { imageId: 'slskd' },
    sdk.Mounts.of(),
    'download-folder',
    async (sub) => {
      const outcome = await sub.tryMountSharedVolume({
        id,
        mountpoint,
        readonly: false,
      })
      if (outcome.kind !== 'mounted') return 'offline' as const
      const layout = downloadLayout(mountpoint, folder)
      await sub.execFail(
        ['mkdir', '-p', '--', layout.downloadDir, layout.incompleteDir],
        { user: 'root' },
      )
      return 'ready' as const
    },
  ).catch((e) => {
    console.error(`Preparing ${folder} on the shared volume:`, e)
    return 'failed' as const
  })
}

/** Why slskd cannot save to the shared volume that holds the download folder, or null. */
async function volumeProblem(
  effects: T.Effects,
  { folder }: Place,
  grant: T.GrantedSharedVolume | null,
): Promise<string | null> {
  if (!grant) {
    return i18n(
      'slskd no longer has access to the shared volume that holds the download folder, so it is not running. Give it read/write access again in StartOS, or choose another location in Download Folder.',
    )
  }
  const volume = grant.name
  if (grant.readonly) {
    return i18n(
      'slskd has read-only access to ${volume}, so it is not running. Change the access to read/write in StartOS, or choose another location in Download Folder.',
      { volume },
    )
  }
  switch (await createVolumeFolder(effects, grant.id, folder)) {
    case 'ready':
      return null
    case 'offline':
      return i18n(
        '${volume} is not available, so slskd is not running. It starts once the volume is available again.',
        { volume },
      )
    case 'failed':
      return i18n(
        'slskd cannot create ${folder} on ${volume}, so it is not running. Check the volume, or choose another location in Download Folder.',
        { folder, volume },
      )
  }
}

// StartOS reports changes in a volume's availability, but a mount can fail while it is listed as available.
const volumeRetryMs = 60_000

function retryDownloadFolder(effects: T.Effects) {
  const timer = setTimeout(() => effects.constRetry?.(), volumeRetryMs).unref()
  effects.onLeaveContext(() => clearTimeout(timer))
}

const lidarrShare = sdk.volumes.startos.subpath('lidarr-share')
const lidarrApiKeyFile = FileHelper.string(`${lidarrShare}/api-key`)

async function readLidarrApiKey(effects: T.Effects) {
  const published = await sdk
    .getServiceManifest(
      effects,
      'lidarr',
      (m) => m?.volumes.includes('public') ?? false,
    )
    .const()
  if (!published) return null
  try {
    // Lidarr can reuse its bridge address with a different public volume.
    await mkdir(lidarrShare, { recursive: true })
    await sdk.mount(effects, {
      location: lidarrShare,
      target: {
        packageId: 'lidarr',
        volumeId: 'public',
        subpath: null,
        readonly: true,
        idmap: [],
      },
    })
    return await lidarrApiKeyFile
      .read(
        (key) => key,
        (prev, next) => next === null || prev === next,
      )
      .const(effects)
  } catch {
    return null
  }
}

export const main = sdk.setupMain(async ({ effects }) => {
  console.info(i18n('Starting slskd!'))
  const store = await storeJson.read().const(effects)
  const adminPassword = store?.adminPassword
  const jwtKey = store?.jwtKey
  const startosApiKey = store?.startosApiKey
  const soularrApiKey = store?.soularrApiKey
  const appApiKey = store?.appApiKey
  const soulseekUsername = store?.soulseekUsername
  const soulseekPassword = store?.soulseekPassword
  const target = store && downloadPlace(store)
  if (
    !store ||
    !adminPassword ||
    !jwtKey ||
    !startosApiKey ||
    !soularrApiKey ||
    !appApiKey ||
    !soulseekUsername ||
    !soulseekPassword ||
    !target
  ) {
    throw new Error('Setup is incomplete: complete the critical tasks first')
  }

  const shareTarget = sharePlace(store)
  const grants =
    target.source === 'volume' || shareTarget?.source === 'volume'
      ? await sdk.getSharedVolumes(effects).const()
      : []
  const download = locate(target, grants)
  const problem =
    target.source === 'volume'
      ? await volumeProblem(effects, target, download?.grant ?? null)
      : (await fileManagerInstalled(effects, target.source))
        ? null
        : i18n(
            '${fileManager} is not installed, so slskd is not running. Install it, or choose another location in Download Folder.',
            { fileManager: fileManagerTitles[target.source] },
          )
  if (!download || problem) {
    if (download?.grant && !download.grant.readonly) {
      retryDownloadFolder(effects)
    }
    return sdk.Daemons.of(effects).addHealthCheck('download-folder', {
      ready: {
        display: i18n('Download Folder'),
        gracePeriod: 0,
        trigger: sdk.trigger.onceTrigger,
        fn: () => ({ result: 'failure', message: problem ?? '' }),
      },
      requires: [],
    })
  }
  const layout = downloadLayout(storageRoot(download), target.folder)
  const downloadDir = layout.downloadDir

  const sharing = await resolveSharing(effects, shareTarget, target, grants)
  const shared = sharing?.kind === 'ready' ? sharing.folder : null
  const assignedPeerPort = await sdk.host
    .getOwn(
      effects,
      peerHostId,
      (host) => host?.bindings[peerPort]?.net.assignedPort ?? null,
    )
    .const()

  const pluginApiKey = store.lidarrPluginEnabled ? store.pluginApiKey : null

  const yml: SlskdYml = {
    remote_configuration: false,
    remote_file_management: false,
    flags: { no_version_check: true },
    directories: {
      downloads: downloadDir,
      incomplete: layout.incompleteDir,
    },
    shares: { directories: shared ? [shared.dir] : [] },
    web: {
      port: uiPort,
      ip_address: '0.0.0.0',
      https: { disabled: true },
      authentication: {
        disabled: false,
        username: adminUsername,
        password: adminPassword,
        jwt: { key: jwtKey, ttl: 604800000 },
        api_keys: {
          startos: {
            key: startosApiKey,
            role: 'readonly',
            cidr: localhostOnly,
          },
          ...(store.soularrEnabled
            ? {
                soularr: {
                  key: soularrApiKey,
                  role: 'readwrite' as const,
                  cidr: localhostOnly,
                },
              }
            : {}),
          app: {
            key: appApiKey,
            role: 'readwrite' as const,
            cidr: bridgeOnly,
          },
          // Tubifarry's connection test reads /api/v0/options, which slskd reserves for administrators.
          ...(pluginApiKey
            ? {
                lidarr: {
                  key: pluginApiKey,
                  role: 'administrator' as const,
                  cidr: bridgeOnly,
                },
              }
            : {}),
        },
      },
    },
    soulseek: {
      username: soulseekUsername,
      password: soulseekPassword,
      listen_ip_address: '0.0.0.0',
      listen_port: peerPort,
    },
    // An absent limit is slskd's own default: unlimited.
    transfers: {
      upload: {
        slots: store.uploadSlots,
        ...(store.uploadSpeedLimit !== null
          ? { speed_limit: store.uploadSpeedLimit }
          : {}),
      },
      download: {
        ...(store.downloadSlots !== null ? { slots: store.downloadSlots } : {}),
        ...(store.downloadSpeedLimit !== null
          ? { speed_limit: store.downloadSpeedLimit }
          : {}),
      },
    },
  }
  await slskdYml.write(effects, yml)

  let slskdMounts = mountDownload(
    sdk.Mounts.of().mountVolume({
      volume: sdk.volumes.main,
      subpath: 'slskd',
      mountpoint: appDir,
      readonly: false,
    }),
    download,
    layout,
  )
  if (shared) {
    slskdMounts = mountStorage(slskdMounts, shared.place, {
      mountpoint: shared.dir,
      subpath: shared.place.folder || null,
      readonly: true,
    })
  }

  const slskdSub = sdk.SubContainer.of(
    effects,
    { imageId: 'slskd' },
    slskdMounts,
    'slskd-sub',
  )

  const minutes = store.soularrIntervalMinutes
  let soularrSub: typeof slskdSub | null = null
  let lidarrProblem: 'missing' | 'key' | null = null
  let lidarr: Parameters<typeof lidarrStatus>[0] | null = null

  if (store.soularrEnabled) {
    const lidarrAddress = await sdk.host
      .getBridgeAddress(effects, {
        packageId: 'lidarr',
        hostId: lidarrHostId,
        internalPort: lidarrPort,
        ssl: false,
      })
      .const()
    const lidarrApiKey = lidarrAddress ? await readLidarrApiKey(effects) : null

    if (!lidarrAddress) {
      lidarrProblem = 'missing'
    } else if (!lidarrApiKey) {
      lidarrProblem = 'key'
    } else {
      // A volume's name may contain `$`, which Soularr's parser expands unless doubled.
      const soularrDownloadDir = downloadDir.replaceAll('$', () => '$$')
      // Soularr reads this file at the start of every pass.
      await configIni.write(effects, {
        Lidarr: {
          api_key: lidarrApiKey,
          host_url: `http://${lidarrAddress}`,
          download_dir: soularrDownloadDir,
        },
        Slskd: {
          api_key: soularrApiKey,
          host_url: `http://127.0.0.1:${uiPort}`,
          url_base: '/',
          download_dir: soularrDownloadDir,
        },
        'Search Settings': {
          allowed_filetypes: store.soularrFiletypes,
          search_type: 'incrementing_page',
          search_source: store.soularrSearchSource,
          number_of_albums_to_grab: String(store.soularrAlbumsPerCheck),
          minimum_filename_match_ratio: String(store.soularrMatchRatio),
          album_prepend_artist: pyBool(store.soularrSearchWithArtist),
        },
        'Download Settings': {
          download_filtering: pyBool(store.soularrMusicFilesOnly),
        },
        Logging: { log_to_file: 'False' },
      })
      lidarr = {
        address: lidarrAddress,
        apiKey: lidarrApiKey,
        downloadDir,
        storage: download.storage,
        onVolume: target.source === 'volume',
        minutes,
      }
      soularrSub = sdk.SubContainer.of(
        effects,
        { imageId: 'soularr' },
        mountDownload(
          sdk.Mounts.of().mountVolume({
            volume: sdk.volumes.main,
            subpath: 'soularr',
            mountpoint: soularrDataDir,
            readonly: false,
          }),
          download,
          layout,
        ),
        'soularr-sub',
      )
    }
  }

  return sdk.Daemons.of(effects)
    .addOneshot('prepare-downloads', {
      subcontainer: slskdSub,
      exec: {
        // FAT and exFAT drives refuse chown, but slskd can still write there.
        command: [
          'sh',
          '-c',
          'mkdir -p -- "$1" "$2" || exit 1; if [ "$3" = network ]; then exit 0; fi; chown 1000:1000 -- "$1" "$2" || echo "Could not give uid 1000 ownership of the download folder; leaving it as it is." >&2',
          'sh',
          downloadDir,
          layout.incompleteDir,
          download.grant?.kind === 'network' ? 'network' : 'local',
        ],
        user: 'root',
      },
      requires: [],
    })
    .addDaemon('primary', {
      subcontainer: slskdSub,
      exec: {
        command: sdk.useEntrypoint(),
        runAsInit: true,
        env: { PUID: '1000', PGID: '1000', TZ: 'Etc/UTC' },
      },
      ready: {
        display: i18n('Web Interface'),
        fn: () =>
          sdk.healthCheck.checkWebUrl(
            effects,
            `http://127.0.0.1:${uiPort}/health`,
            {
              successMessage: i18n('The web interface is ready'),
              errorMessage: i18n('The web interface is not ready'),
            },
          ),
      },
      requires: ['prepare-downloads'],
    })
    .addHealthCheck('soulseek', {
      ready: {
        display: i18n('Soulseek Network'),
        gracePeriod: 60_000,
        trigger: sdk.trigger.statusTrigger(30_000, {
          starting: 5_000,
          failure: 10_000,
        }),
        fn: () =>
          soulseekStatus(startosApiKey, soulseekUsername, assignedPeerPort),
      },
      requires: ['primary'],
    })
    .addHealthCheck('sharing', () => {
      if (!sharing) return null
      return {
        ready: {
          display: i18n('Sharing'),
          gracePeriod: 0,
          trigger:
            sharing.kind === 'offline'
              ? sdk.trigger.statusTrigger(volumeRetryMs, { starting: 0 })
              : sdk.trigger.onceTrigger,
          fn: async (signal) => {
            if (
              sharing.kind === 'offline' &&
              (await findFolder(effects, sharing.folder)) === 'found' &&
              !signal.aborted
            ) {
              effects.constRetry?.()
            }
            return {
              result: sharing.kind === 'ready' ? 'success' : 'failure',
              message: sharing.message,
            }
          },
        },
        requires: ['primary'],
      }
    })
    .addHealthCheck('lidarr-missing', () =>
      lidarrProblem === 'missing'
        ? {
            ready: {
              display: i18n('Lidarr Automation'),
              gracePeriod: 0,
              trigger: sdk.trigger.onceTrigger,
              fn: () => ({
                result: 'failure' as const,
                message: i18n('Lidarr is not installed'),
              }),
            },
            requires: [],
          }
        : null,
    )
    .addHealthCheck('lidarr-key', () =>
      lidarrProblem === 'key'
        ? {
            ready: {
              display: i18n('Lidarr Automation'),
              gracePeriod: 0,
              trigger: sdk.trigger.onceTrigger,
              fn: () => ({
                result: 'failure' as const,
                message: i18n(
                  'Lidarr has not shared its API key. Update Lidarr, then restart slskd.',
                ),
              }),
            },
            requires: [],
          }
        : null,
    )
    .addOneshot('prepare-soularr', () =>
      soularrSub
        ? {
            subcontainer: soularrSub,
            exec: {
              command: ['chown', '1000:1000', soularrDataDir],
              user: 'root',
            },
            requires: [],
          }
        : null,
    )
    .addDaemon('soularr', () =>
      soularrSub
        ? {
            subcontainer: soularrSub,
            exec: {
              command: ['sh', '-c', soularrLoop],
              user: 'soularr',
              env: { SOULARR_INTERVAL: String(minutes * 60) },
            },
            ready: {
              display: i18n('Lidarr Automation'),
              trigger: sdk.trigger.statusTrigger(30_000, { starting: 5_000 }),
              fn: () =>
                lidarr
                  ? lidarrStatus(lidarr)
                  : {
                      result: 'starting' as const,
                      message: i18n('Waiting for slskd'),
                    },
            },
            requires: ['primary', 'prepare-soularr'],
          }
        : null,
    )
})
