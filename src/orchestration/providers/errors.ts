import { ProviderError } from '../types'; // our shared provider error type

// build our error from a status
// retryable means another model might work
// like rate limits outages and timeouts
// also dropped models and bad keys
// a malformed request fails everywhere
// so 400 and 422 never retry
export function fromStatus(provider: string, status: number | undefined, message: string): ProviderError {
	// retry unless the request was bad
	const retryable = status === undefined || !(status === 400 || status === 422);
	// error text names the provider
	return new ProviderError(`${provider}: ${message}`, provider, retryable, status);
}

// error for a missing api key
export function missingKey(provider: string, env: string): ProviderError {
	// another provider may still work
	return new ProviderError(`${provider}: environment variable ${env} is not set`, provider, true);
}
