import { runtimeConfig } from '@/config/runtime'

export interface EnvironmentLoginStatus {
  successful: boolean
  completedAt: number
}

export interface EnvironmentLoginStatusService {
  list(): Promise<Record<string, EnvironmentLoginStatus>>
  save(environmentId: string, status: EnvironmentLoginStatus): Promise<void>
}

export class HttpEnvironmentLoginStatusService implements EnvironmentLoginStatusService {
  constructor(private readonly baseUrl = runtimeConfig.runnerBaseUrl) {}

  async list(): Promise<Record<string, EnvironmentLoginStatus>> {
    const response = await this.request({ cache: 'no-store' })
    const payload = await response.json() as { statuses: Record<string, EnvironmentLoginStatus> }
    return payload.statuses
  }

  async save(environmentId: string, { successful, completedAt }: EnvironmentLoginStatus): Promise<void> {
    await this.request({ method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ environmentId, successful, completedAt }) })
  }

  private async request(init: RequestInit): Promise<Response> {
    const response = await fetch(`${this.baseUrl}/environment-login-status`, {
      ...init, signal: AbortSignal.timeout(3_000),
    })
    if (!response.ok) throw new Error('登录状态同步失败')
    return response
  }
}

export async function recordEnvironmentLogin<T>(
  service: EnvironmentLoginStatusService | undefined,
  environmentId: string,
  attempt: () => Promise<T>,
  outcome: (result: T) => boolean | null,
  isCancelled: () => boolean = () => false,
): Promise<T> {
  let successful: boolean | null = false
  try {
    const result = await attempt()
    successful = outcome(result)
    return result
  } finally {
    if (service && successful !== null && !isCancelled()) {
      try {
        await service.save(environmentId, { successful, completedAt: Date.now() })
      } catch {
        // Status storage must not change the actual login or its error.
      }
    }
  }
}
