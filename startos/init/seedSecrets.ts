import { storeJson } from '../fileModels/store.json'
import { sdk } from '../sdk'
import { newKey } from '../utils'

export const seedSecrets = sdk.setupOnInit(async (effects) => {
  const store = await storeJson.read().once()
  await storeJson.merge(effects, {
    jwtKey: store?.jwtKey ?? newKey(),
    startosApiKey: store?.startosApiKey ?? newKey(),
    soularrApiKey: store?.soularrApiKey ?? newKey(),
    appApiKey: store?.appApiKey ?? newKey(),
  })
})
