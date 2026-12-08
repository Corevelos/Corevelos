/** Raw-body verified GitHub App webhooks for installation sync and push auto-deploys. */
import type { FastifyPluginAsync } from 'fastify'
import { GitHubAppClient } from '../../hosting/github.js'
import type { HostingConfig } from '../../hosting/config.js'
import type { HostingService } from '../../hosting/service.js'

const githubWebhookRoutes: FastifyPluginAsync<{
  hosting?: HostingConfig
  services?: HostingService
}> = async (fastify, { hosting, services }) => {
  fastify.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => {
    try {
      done(null, { raw: body, json: JSON.parse(body.toString('utf8')) as unknown })
    } catch (error) {
      done(error as Error, undefined)
    }
  })

  fastify.post('/webhook', { config: { rateLimit: false } }, async (request, reply) => {
    const secret = hosting?.HOSTING_GITHUB_WEBHOOK_SECRET
    if (!secret || !services) {
      return reply.code(503).send({ error: { code: 'upstream_error', message: 'GitHub webhook handler not configured' } })
    }
    const payload = request.body as { raw: Buffer; json: unknown }
    const sigHeader = request.headers['x-hub-signature-256']
    const signature = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader
    if (!GitHubAppClient.verifyWebhookSignature(payload.raw, signature, secret)) {
      return reply.code(401).send({ error: { code: 'unauthorized', message: 'invalid GitHub webhook signature' } })
    }
    const eventHeader = request.headers['x-github-event']
    const eventType = Array.isArray(eventHeader) ? eventHeader[0] : eventHeader
    const deliveryHeader = request.headers['x-github-delivery']
    const deliveryId = Array.isArray(deliveryHeader) ? deliveryHeader[0] : deliveryHeader
    if (!eventType) {
      return reply.code(400).send({ error: { code: 'bad_request', message: 'missing GitHub event header' } })
    }
    const result = await services.handleGitHubWebhook(eventType, deliveryId, payload.json)
    return reply.code(200).send({ received: true, ...result })
  })
}

export default githubWebhookRoutes
