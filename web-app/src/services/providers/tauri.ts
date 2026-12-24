/**
 * Tauri Providers Service - Desktop implementation
 */

import { predefinedProviders } from '@/constants/providers'
import { providerModels } from '@/constants/models'
import { EngineManager, SettingComponentProps } from '@janhq/core'
import { ModelCapabilities } from '@/types/models'
import { MLX_DEFAULT_CTX_LEN, modelSettings } from '@/lib/predefined'
import { fetch as fetchTauri } from '@tauri-apps/plugin-http'
import { invoke } from '@tauri-apps/api/core'
import { DefaultProvidersService } from './default'
import { getModelCapabilities } from '@/lib/models'
import {
  API_KEY_FALLBACKS_SETTING_KEY,
  providerRemoteApiKeyChain,
} from '@/lib/provider-api-keys'
import { ensureAnthropicHeaders } from '@/lib/remoteModelCatalog'
import { toProviderUnreachable } from '@/lib/provider-unreachable'
import { readReportedContextWindow } from '@/lib/model-window'
import { extensionProviderFetch } from '@/lib/extensions/providers'

/**
 * The keyed shapes of a `/models` body: OpenAI-style `{ data: [...] }`, or
 * `{ models: [...] }`. Some providers send a bare array instead.
 */
type ModelListing = { data?: unknown; models?: unknown }

export class TauriProvidersService extends DefaultProvidersService {
  fetch(): typeof fetch {
    // Tauri implementation uses Tauri's fetch to avoid CORS issues
    return fetchTauri as typeof fetch
  }

  async getProviders(): Promise<ModelProvider[]> {
    try {
      const builtinProviders = predefinedProviders.map((provider) => {
        let models = provider.models as Model[]
        if (Object.keys(providerModels).includes(provider.provider)) {
          const builtInModels = providerModels[
            provider.provider as unknown as keyof typeof providerModels
          ].models as unknown as string[]

          if (Array.isArray(builtInModels)) {
            models = builtInModels.map((model) => {
              const modelManifest = models.find((e) => e.id === model)
              // TODO: Check chat_template for tool call support
              return {
                ...(modelManifest ?? { id: model, name: model }),
                capabilities: getModelCapabilities(provider.provider, model),
              } as Model
            })
          }
        }

        return {
          ...provider,
          models,
        }
      }).filter(Boolean)

      const runtimeProviders: ModelProvider[] = []
      for (const [providerName, value] of EngineManager.instance().engines) {
        const models = await value.list() ?? []
        const provider: ModelProvider = {
          active: false,
          persist: true,
          provider: providerName,
          base_url:
            'inferenceUrl' in value
              ? (value.inferenceUrl as string).replace('/chat/completions', '')
              : '',
          settings: (await value.getSettings()).map((setting) => {
            return {
              key: setting.key,
              title: setting.title,
              description: setting.description,
              controller_type: setting.controllerType as unknown,
              controller_props: setting.controllerProps as unknown,
            }
          }) as ProviderSetting[],
          models: await Promise.all(
            models.map(async (model) => {
              let capabilities: string[] = []

              if ('capabilities' in model && Array.isArray(model.capabilities)) {
                capabilities = [...(model.capabilities as string[])]
              }
              if (!capabilities.includes(ModelCapabilities.TOOLS)) {
                try {
                  const toolSupported = await value.isToolSupported(model.id)
                  if (toolSupported) {
                    capabilities.push(ModelCapabilities.TOOLS)
                  }
                } catch (error) {
                  console.warn(
                    `Failed to check tool support for model ${model.id}:`,
                    error
                  )
                  // Continue without tool capabilities if check fails
                }
              }

              // Add embeddings capability for embedding models
              if (model.embedding && !capabilities.includes(ModelCapabilities.EMBEDDINGS)) {
                capabilities = [...capabilities, ModelCapabilities.EMBEDDINGS]
              }

              return {
                id: model.id,
                model: model.id,
                name: model.name,
                displayName: model.name,
                description: model.description,
                capabilities,
                embedding: model.embedding, // Preserve embedding flag for filtering in UI
                imported: (model as { imported?: boolean }).imported,
                template_kwargs: (model as { template_kwargs?: TemplateKwarg[] })
                  .template_kwargs,
                provider: providerName,
                settings: Object.values(modelSettings).reduce(
                  (acc, setting) => {
                    acc[setting.key] = {
                      ...setting,
                      controller_props: {
                        ...setting.controller_props,
                        ...(setting.key === 'ctx_len' && providerName === 'mlx'
                          ? { value: MLX_DEFAULT_CTX_LEN }
                          : {}),
                      },
                    }
                    return acc
                  },
                  {} as Record<string, ProviderSetting>
                ),
              } as Model
            })
          ),
        }
        runtimeProviders.push(provider)
      }

      return runtimeProviders.concat(builtinProviders as ModelProvider[])
    } catch (error: unknown) {
      console.error('Error getting providers in Tauri:', error)
      return []
    }
  }

  async deleteProviderKeys(providerName: string): Promise<void> {
    try {
      await invoke('delete_provider_keys', { provider: providerName })
    } catch (error) {
      console.error(`Failed to delete keyring keys for ${providerName}:`, error)
    }
  }

  async fetchModelsFromProvider(provider: ModelProvider): Promise<string[]> {
    const data = await this.fetchModelListing(provider)
    const listing = (data ?? {}) as ModelListing

    if (Array.isArray(listing.data)) {
      return listing.data
        .map((model: { id: string }) => model.id)
        .filter(Boolean)
    }
    if (Array.isArray(data)) {
      return data
        .filter(Boolean)
        .map((model) =>
          typeof model === 'object' && 'id' in model ? model.id : model
        )
    }
    if (Array.isArray(listing.models)) {
      return listing.models
        .map((model: string | { id: string }) =>
          typeof model === 'string' ? model : model.id
        )
        .filter(Boolean)
    }
    console.warn('Unexpected response format from provider API:', data)
    return []
  }

  async fetchModelContextWindows(
    provider: ModelProvider
  ): Promise<Record<string, number>> {
    const data = await this.fetchModelListing(provider)
    const listing = (data ?? {}) as ModelListing
    const entries: unknown[] = Array.isArray(data)
      ? data
      : Array.isArray(listing.data)
        ? listing.data
        : Array.isArray(listing.models)
          ? listing.models
          : []
    const windows: Record<string, number> = {}
    for (const entry of entries) {
      const id = (entry as { id?: unknown } | null)?.id
      const tokens = readReportedContextWindow(entry)
      if (typeof id === 'string' && tokens !== undefined) windows[id] = tokens
    }
    return windows
  }

  /**
   * The parsed body of the provider's `GET {base_url}/models`, sent with its
   * key chain and custom headers. Shared by the model list and the context
   * windows it reports, so both reach the provider the same way.
   */
  private async fetchModelListing(
    provider: ModelProvider
  ): Promise<unknown> {
    if (!provider.base_url) {
      throw new Error('Provider must have base_url configured')
    }

    try {
      // A contributed provider is reached only on its extension's checked
      // network path, and never presents itself as the app.
      const extensionFetch = extensionProviderFetch(provider, 'whole')
      const fetchImpl: typeof globalThis.fetch = extensionFetch ?? fetchTauri
      const keyChain = providerRemoteApiKeyChain(provider)
      const keyAttempts: (string | undefined)[] =
        keyChain.length > 0 ? keyChain : [undefined]

      let lastStatus = 0
      let lastStatusText = ''

      for (let ki = 0; ki < keyAttempts.length; ki++) {
        const key = keyAttempts[ki]
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        }

        if (
          !extensionFetch &&
          (provider.base_url.includes('localhost:') ||
            provider.base_url.includes('127.0.0.1:'))
        ) {
          headers['Origin'] = 'tauri://localhost'
        }

        if (key) {
          headers['x-api-key'] = key
          headers['Authorization'] = `Bearer ${key}`
        }

        if (provider.custom_header) {
          provider.custom_header.forEach((header) => {
            headers[header.header] = header.value
          })
        }

        ensureAnthropicHeaders(provider, headers)

        const response = await fetchImpl(`${provider.base_url}/models`, {
          method: 'GET',
          headers,
        })

        lastStatus = response.status
        lastStatusText = response.statusText

        if (
          [401, 403, 429].includes(response.status) &&
          ki < keyAttempts.length - 1
        ) {
          continue
        }

        if (!response.ok) {
          if (response.status === 401) {
            throw new Error(
              `Authentication failed: API key is required or invalid for ${provider.provider}`
            )
          }
          if (response.status === 403) {
            throw new Error(
              `Access forbidden: Check your API key permissions for ${provider.provider}`
            )
          }
          if (response.status === 404) {
            throw new Error(
              `Models endpoint not found for ${provider.provider}. Check the base URL configuration.`
            )
          }
          throw new Error(
            `Failed to fetch models from ${provider.provider}: ${response.status} ${response.statusText}`
          )
        }

        return await response.json()
      }

      throw new Error(
        `Failed to fetch models from ${provider.provider}: ${lastStatus} ${lastStatusText}`
      )
    } catch (error) {
      console.error('Error fetching models from provider:', error)

      // Preserve structured error messages thrown above
      const structuredErrorPrefixes = [
        'Authentication failed',
        'Access forbidden',
        'Models endpoint not found',
        'Failed to fetch models from',
      ]

      if (
        error instanceof Error &&
        structuredErrorPrefixes.some((prefix) =>
          (error as Error).message.startsWith(prefix)
        )
      ) {
        throw new Error(error.message)
      }

      // `@tauri-apps/plugin-http` rejects with a plain string, not an Error,
      // so `error instanceof Error` alone reported every connection failure
      // as "Unknown error".
      const unreachable = toProviderUnreachable(
        error,
        `${provider.base_url}/models`
      )
      if (unreachable) throw unreachable

      const message = error instanceof Error ? error.message : String(error)

      // Provide helpful error message for any connection errors
      if (message.includes('fetch')) {
        throw new Error(
          `Cannot connect to ${provider.provider} at ${provider.base_url}. Please check that the service is running and accessible.`
        )
      }

      // Generic fallback
      throw new Error(
        `Unexpected error while fetching models from ${provider.provider}: ${message}`
      )
    }
  }

  async updateSettings(
    providerName: string,
    settings: ProviderSetting[]
  ): Promise<void> {
    try {
      // API keys are persisted to the OS keyring only (via
      // register_provider_config), never to the extension's settings.json.
      // Blank the key entries at this single chokepoint regardless of caller.
      const isSecretKey = (key: string) =>
        key === 'api-key' || key === API_KEY_FALLBACKS_SETTING_KEY
      return EngineManager.instance()
        .get(providerName)
        ?.updateSettings(
          settings.map((setting) => ({
            ...setting,
            controllerProps: {
              ...setting.controller_props,
              value: isSecretKey(setting.key)
                ? ''
                : setting.controller_props.value !== undefined
                  ? setting.controller_props.value
                  : '',
            },
            controllerType: setting.controller_type,
          })) as SettingComponentProps[]
        )
    } catch (error) {
      console.error('Error updating settings in Tauri:', error)
      throw error
    }
  }
}
