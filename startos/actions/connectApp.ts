import { storeJson } from '../fileModels/store.json'
import { i18n } from '../i18n'
import { sdk } from '../sdk'
import {
  configuredDownloadDir,
  defaultVolumeFolder,
  newKey,
  sharedVolumePath,
  uiHostId,
  uiPort,
} from '../utils'

const { InputSpec, Value } = sdk

const inputSpec = InputSpec.of({
  replaceKey: Value.toggle({
    name: i18n('Replace the API Key'),
    description: i18n(
      'Create a new API key. Apps that use the old one stop working until you give them the new one, and slskd restarts.',
    ),
    default: false,
  }),
})

export const connectApp = sdk.Action.withInput(
  'connect-app',

  async () => ({
    name: i18n('Connect Another App'),
    description: i18n(
      'Shows the address, API key and download folder that another app on this server, such as Downtify, needs to search and download through slskd.',
    ),
    warning: null,
    allowedStatuses: 'any',
    group: i18n('Connected Apps'),
    visibility: 'enabled',
  }),

  inputSpec,

  async () => null,

  async ({ effects, input }) => {
    const address = await sdk.host
      .getBridgeAddress(effects, {
        hostId: uiHostId,
        internalPort: uiPort,
        ssl: false,
      })
      .once()
    if (!address) {
      throw new Error(
        i18n(
          'slskd has no address or API key yet. Start slskd, then try again.',
        ),
      )
    }
    const store = await storeJson.read().once()
    let apiKey = input.replaceKey ? null : store?.appApiKey
    if (!apiKey) {
      apiKey = newKey()
      await storeJson.merge(effects, { appApiKey: apiKey })
    }
    const grants = await sdk.getSharedVolumes(effects).once()
    const configured = store ? configuredDownloadDir(store, grants) : null

    return {
      version: '1' as const,
      title: i18n('Connect Another App'),
      message: i18n(
        'Enter this URL and API key in the other app. If it also reads the downloaded files, give it access to the storage that holds them and enter the path below. The key can also read and send Soulseek messages, so treat it like a password. Run this action again to see them later.',
      ),
      result: {
        type: 'group' as const,
        value: [
          {
            type: 'single' as const,
            name: 'URL',
            description: null,
            value: `http://${address}`,
            masked: false,
            copyable: true,
            qr: false,
            launchable: false,
          },
          {
            type: 'single' as const,
            name: i18n('API Key'),
            description: null,
            value: apiKey,
            masked: true,
            copyable: true,
            qr: false,
            launchable: false,
          },
          {
            type: 'single' as const,
            name: i18n('Download folder path'),
            description: configured
              ? i18n(
                  'Where slskd puts finished downloads. An app that sees this storage at another path needs that path instead. Unfinished downloads stay in a hidden folder beside this one.',
                )
              : i18n(
                  'slskd has no download folder it can use yet. Save Download Folder, then run this action again. The path shown is only an example.',
                ),
            value:
              configured ??
              `${sharedVolumePath(i18n('<volume name>'))}/${defaultVolumeFolder}`,
            masked: false,
            copyable: configured !== null,
            qr: false,
            launchable: false,
          },
        ],
      },
    }
  },
)
