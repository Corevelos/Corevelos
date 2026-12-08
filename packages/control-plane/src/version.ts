/**
 * One home for the platform's identity, so the brand cannot drift between the
 * OpenAPI document, `GET /health`, the log stream, and the User-Agent CubeAPI
 * records against us.
 */

/** The platform. Shown to API consumers in the OpenAPI document. */
export const PLATFORM_NAME = 'Corevelos'

/** This service within the platform, surfaced in `GET /health` and every log line. */
export const SERVICE_NAME = 'corevelos-sandbox-backend'

/** Keep in step with `package.json`'s `version`. */
export const SERVICE_VERSION = '1.0.0'

/**
 * Sent on outbound calls to CubeAPI so the gateway's access log attributes
 * MicroVM traffic to Corevelos rather than to a bare `node`.
 */
export const USER_AGENT = `${SERVICE_NAME}/${SERVICE_VERSION}`

/** Public REST API prefix. */
export const API_PREFIX = '/api/v1'
