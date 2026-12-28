import { Context, Effect, Layer } from "effect"
import { CapabilityDeniedError, type Capability, type ServiceDescriptor } from "@stax/core"

export interface AnnouncedService<TProvider = unknown> {
  readonly descriptor: ServiceDescriptor
  readonly provider: TProvider
}

export type RegistryEvent =
  | { readonly _tag: "Announced"; readonly service: AnnouncedService }
  | { readonly _tag: "Revoked"; readonly uuid: string; readonly rdns: string }

export type RegistryListener = (event: RegistryEvent) => void

/**
 * Pure capability intersection (`manifest ∩ userGrant`):
 * returns deduplicated sorted capabilities present in BOTH sets.
 */
export function intersectCapabilities(
  manifestCapabilities: ReadonlyArray<Capability>,
  userGrant: ReadonlyArray<Capability>,
): ReadonlyArray<Capability> {
  const grantSet = new Set(userGrant)
  const out = new Set<Capability>()
  for (const cap of manifestCapabilities) {
    if (grantSet.has(cap)) out.add(cap)
  }
  return [...out].sort() as ReadonlyArray<Capability>
}

export function requireCapability(
  granted: ReadonlyArray<Capability>,
  required: Capability,
): Effect.Effect<void, CapabilityDeniedError> {
  return granted.includes(required)
    ? Effect.void
    : Effect.fail(
        new CapabilityDeniedError({
          capability: required,
          reason: `Capability ${required} is not in manifest ∩ userGrant`,
        }),
      )
}

export interface ServiceRegistryShape {
  readonly announce: <T>(
    descriptor: ServiceDescriptor,
    provider: T,
  ) => Effect.Effect<() => void>
  readonly findByRdns: <T = unknown>(
    rdns: string,
  ) => Effect.Effect<AnnouncedService<T> | undefined>
  readonly list: () => Effect.Effect<ReadonlyArray<AnnouncedService>>
  readonly subscribe: (listener: RegistryListener) => Effect.Effect<() => void>
}

export class ServiceRegistry extends Context.Service<ServiceRegistry, ServiceRegistryShape>()(
  "@stax/services/ServiceRegistry",
) {}

interface RegisteredEntry {
  readonly regId: symbol
  readonly service: AnnouncedService
}

export function makeInMemoryServiceRegistry(): ServiceRegistryShape {
  const services = new Map<string, RegisteredEntry>()
  const listeners = new Set<RegistryListener>()

  // A listener that throws must not stop other listeners or the operation that notified it.
  const deliver = (listener: RegistryListener, event: RegistryEvent) => {
    try {
      listener(event)
    } catch (cause) {
      console.error("ServiceRegistry listener threw", cause)
    }
  }

  const notify = (event: RegistryEvent) => {
    for (const listener of [...listeners]) {
      deliver(listener, event)
    }
  }

  return {
    announce: <T>(descriptor: ServiceDescriptor, provider: T) =>
      Effect.sync(() => {
        const regId = Symbol(descriptor.info.uuid)
        const entry: AnnouncedService<T> = { descriptor, provider }
        services.set(descriptor.info.uuid, { regId, service: entry })
        notify({ _tag: "Announced", service: entry })

        let disposed = false
        return () => {
          if (disposed) return
          disposed = true
          const current = services.get(descriptor.info.uuid)
          if (current !== undefined && current.regId === regId) {
            services.delete(descriptor.info.uuid)
            notify({
              _tag: "Revoked",
              uuid: descriptor.info.uuid,
              rdns: descriptor.info.rdns,
            })
          }
        }
      }),

    findByRdns: <T = unknown>(rdns: string) =>
      Effect.sync(() => {
        for (const record of services.values()) {
          if (record.service.descriptor.info.rdns === rdns) {
            return record.service as AnnouncedService<T>
          }
        }
        return undefined
      }),

    list: () => Effect.sync(() => [...services.values()].map((record) => record.service)),

    subscribe: (listener: RegistryListener) =>
      Effect.sync(() => {
        listeners.add(listener)
        // Replay existing announcements deterministically on subscribe (EIP-6963 pattern)
        for (const record of services.values()) {
          deliver(listener, { _tag: "Announced", service: record.service })
        }
        let unsubscribed = false
        return () => {
          if (unsubscribed) return
          unsubscribed = true
          listeners.delete(listener)
        }
      }),
  }
}

export const ServiceRegistryMemory: Layer.Layer<ServiceRegistry> = Layer.sync(
  ServiceRegistry,
  makeInMemoryServiceRegistry,
)
