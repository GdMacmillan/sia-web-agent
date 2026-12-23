/**
 * Node discovery types for remote backend configuration.
 *
 * The concrete NodeRegistry is supplied by the embedding application; this file
 * defines only the interface.
 */

export interface RemoteNodeInfo {
  nodeId: string;
  networkEndpoint: string;
  daemonPort: number;
  name?: string | null;
}

export type NodeDiscoveryFn = (
  excludeNodeId?: string,
) => Promise<RemoteNodeInfo[]>;
