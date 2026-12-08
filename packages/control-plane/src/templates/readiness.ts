import type { CubeOpsNodeRecord } from '../services/cubeOpsClient.js'

/** Global READY is insufficient: at least one replica must be schedulable now. */
export function hasSchedulableReplica(
  detail: { replicas?: unknown[] | null },
  nodes: readonly CubeOpsNodeRecord[],
): boolean {
  const healthyIds = new Set(nodes
    .filter(node => node.Healthy === true && node.ReportedReady === true && node.SchedulingDisabled !== true)
    .flatMap(node => [node.InstanceID, node.IP]))
  return (detail.replicas ?? []).some(value => {
    if (typeof value !== 'object' || value === null) return false
    const replica = value as { status?: unknown; node_id?: unknown; node_ip?: unknown }
    return replica.status === 'READY' && [replica.node_id, replica.node_ip]
      .some(id => typeof id === 'string' && healthyIds.has(id))
  })
}
