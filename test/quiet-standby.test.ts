import { setTimeout as wait } from 'node:timers/promises'
import type { Logging } from 'homebridge'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PhilipsCoapClient } from '../src/airctrl/client.js'
import { decrypt, encrypt } from '../src/airctrl/crypto.js'
import { CoapOption, bufferToUint, uintToBuffer } from '../src/airctrl/coap/message.js'
import { DeviceCoordinator } from '../src/device/coordinator.js'
import { pathOf, startFakeDevice, type FakeDevice } from './helpers/fake-device.js'

const SYNC_KEY = '0DC377BA'
const maxAge = (seconds: number) => [{ number: CoapOption.MaxAge, value: uintToBuffer(seconds) }]
const observeValue = (request: FakeDevice['requests'][number]) => {
  const option = request.options.find((o) => o.number === CoapOption.Observe)
  return option && bufferToUint(option.value)
}

function logging() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logging
}

function encryptStatus(reported: Record<string, unknown>): string {
  return encrypt(SYNC_KEY, JSON.stringify({ state: { reported } }))
}

describe('Standby quiet recovery across UDP, client, and coordinator', () => {
  let device: FakeDevice | undefined
  let coordinator: DeviceCoordinator | undefined

  afterEach(async () => {
    coordinator?.shutdown()
    coordinator = undefined
    await wait(5)
    await device?.close()
    device = undefined
    vi.useRealTimers()
  })

  it('keeps an AC2889/50 in standby available, accepts power-on control, and resumes status', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let power: '0' | '1' = '0'
    let answeredInitial = false
    const receivedControls: Array<Record<string, unknown>> = []

    device = await startFakeDevice((request) => {
      const path = pathOf(request)
      if (path === '/sys/dev/sync') return { payload: SYNC_KEY }
      if (path === '/sys/dev/status' && observeValue(request) === 0) {
        if (!answeredInitial) {
          answeredInitial = true
          return {
            payload: encryptStatus({ pwr: '0', modelid: 'AC2889/50' }),
            options: maxAge(60),
          }
        }
        if (power === '1') {
          return {
            payload: encryptStatus({ pwr: '1', modelid: 'AC2889/50' }),
            options: maxAge(60),
          }
        }
        // Standby firmware ignores Observe registrations while powered off.
        return undefined
      }
      if (path === '/sys/dev/control') {
        const parsed = JSON.parse(decrypt(request.payload.toString())) as {
          state?: { desired?: Record<string, unknown> }
        }
        const desired = parsed.state?.desired ?? {}
        receivedControls.push(desired)
        if (desired.pwr === '1') power = '1'
        return { payload: JSON.stringify({ status: 'success' }) }
      }
    })

    const port = device.port
    const log = logging()
    const availability: boolean[] = []
    const statuses: Array<Record<string, unknown>> = []
    coordinator = new DeviceCoordinator(
      new PhilipsCoapClient('127.0.0.1', port),
      log,
      '127.0.0.1',
      async () => new PhilipsCoapClient('127.0.0.1', port),
    )
    coordinator.on('availability', (value) => availability.push(value))
    coordinator.on('status', (status) => statuses.push(status))

    await coordinator.start()
    expect(coordinator.available).toBe(true)
    expect(coordinator.status).toEqual({ pwr: '0', modelid: 'AC2889/50' })

    // Advance past Max-Age (60s) and all three 10s renewal attempts (90s < 180s watchdog).
    await vi.advanceTimersByTimeAsync(60_000)
    await wait(5)
    for (let attempt = 0; attempt < 3; attempt++) {
      await vi.advanceTimersByTimeAsync(10_000)
      await wait(5)
    }

    // Renewal exhausted, but cached status and availability stay intact.
    expect(coordinator.available).toBe(true)
    expect(availability).toEqual([true])
    expect(coordinator.status).toEqual({ pwr: '0', modelid: 'AC2889/50' })
    expect(log.warn).toHaveBeenCalledOnce()
    expect(log.error).not.toHaveBeenCalled()

    // First quiet-recovery reconnect succeeds at sync, then Observe times out after 8s.
    await vi.advanceTimersByTimeAsync(5_000)
    await wait(15)
    await vi.advanceTimersByTimeAsync(8_000)
    await wait(15)
    expect(coordinator.available).toBe(true)
    expect(availability).toEqual([true])

    // Switch the purifier back on while in quiet recovery.
    const controlPromise = coordinator.setControl({ pwr: '1' })
    await wait(15)
    await expect(controlPromise).resolves.toBe(true)
    expect(receivedControls.some((c) => c.pwr === '1')).toBe(true)

    // Expedited reconnect (5s instead of 10s) now receives the awake status.
    await vi.advanceTimersByTimeAsync(5_000)
    await wait(15)

    expect(coordinator.available).toBe(true)
    expect(coordinator.status).toEqual({ pwr: '1', modelid: 'AC2889/50' })
    expect(statuses.at(-1)).toEqual({ pwr: '1', modelid: 'AC2889/50' })
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('status updates resumed'))
  })

  it('marks unavailable when sync also stops answering during quiet recovery', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    let syncOnline = true
    let answeredInitial = false

    device = await startFakeDevice((request) => {
      const path = pathOf(request)
      if (path === '/sys/dev/sync') return syncOnline ? { payload: SYNC_KEY } : undefined
      if (path === '/sys/dev/status' && observeValue(request) === 0 && !answeredInitial) {
        answeredInitial = true
        return {
          payload: encryptStatus({ pwr: '0', modelid: 'AC2889/50' }),
          options: maxAge(60),
        }
      }
      return undefined
    })

    const port = device.port
    const log = logging()
    const availability: boolean[] = []
    coordinator = new DeviceCoordinator(
      new PhilipsCoapClient('127.0.0.1', port),
      log,
      '127.0.0.1',
      async () => new PhilipsCoapClient('127.0.0.1', port),
    )
    coordinator.on('availability', (value) => availability.push(value))

    await coordinator.start()
    expect(coordinator.available).toBe(true)

    // Exhaust Observe renewal to enter quiet recovery.
    await vi.advanceTimersByTimeAsync(60_000)
    await wait(5)
    for (let attempt = 0; attempt < 3; attempt++) {
      await vi.advanceTimersByTimeAsync(10_000)
      await wait(5)
    }
    expect(coordinator.available).toBe(true)

    // Device actually goes offline: sync stops answering.
    syncOnline = false
    await vi.advanceTimersByTimeAsync(5_000)
    await wait(15)
    await vi.advanceTimersByTimeAsync(8_000)
    await wait(15)

    expect(coordinator.available).toBe(false)
    expect(availability).toEqual([true, false])
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('reconnect failed'))
  })
})
