import { ProviderError } from '../types';

/**
 * Turn a status code into a ProviderError. "Retryable" here means another
 * model or provider might succeed: rate limits, outages, timeouts, a model the
 * host has dropped (404), or a key that is missing or refused for this one
 * provider. A malformed request (400, 422) would fail anywhere, so it is not.
 */
export function fromStatus(provider: string, status: number | undefined, message: string): ProviderError {
	const retryable = status === undefined || !(status === 400 || status === 422);
	return new ProviderError(`${provider}: ${message}`, provider, retryable, status);
}

export function missingKey(provider: string, env: string): ProviderError {
	return new ProviderError(`${provider}: environment variable ${env} is not set`, provider, true);
}
