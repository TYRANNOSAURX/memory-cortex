import type { SourceConnector } from "./contract.js";

interface ConnectorInstanceProvenance {
  readonly runtimeIdentities: readonly object[];
}

const INSTANCE_PROVENANCE = new WeakMap<
  SourceConnector,
  ConnectorInstanceProvenance
>();
const OPERATION_PROVENANCE = new WeakMap<
  SourceConnector["authenticate"] | SourceConnector["poll"],
  ConnectorInstanceProvenance
>();

/** Package-private provenance for mock-host restart freshness checks. */
export function registerConnectorInstance(
  facade: SourceConnector,
  source: SourceConnector,
  sourceAuthenticate: SourceConnector["authenticate"],
  sourcePoll: SourceConnector["poll"],
): void {
  const runtimeIdentities = uniqueObjects([
    source,
    ...(INSTANCE_PROVENANCE.get(source)?.runtimeIdentities ?? []),
    ...(OPERATION_PROVENANCE.get(sourceAuthenticate)?.runtimeIdentities ?? []),
    ...(OPERATION_PROVENANCE.get(sourcePoll)?.runtimeIdentities ?? []),
  ]);
  const provenance = Object.freeze({ runtimeIdentities });
  INSTANCE_PROVENANCE.set(facade, provenance);
  OPERATION_PROVENANCE.set(facade.authenticate, provenance);
  OPERATION_PROVENANCE.set(facade.poll, provenance);
}

/** Package-private lookup; copied checked-facade methods retain provenance. */
export function connectorInstanceProvenance(
  connector: SourceConnector,
  authenticate: SourceConnector["authenticate"],
  poll: SourceConnector["poll"],
): readonly object[] {
  const direct = INSTANCE_PROVENANCE.get(connector);
  return uniqueObjects([
    connector,
    ...(direct?.runtimeIdentities ?? []),
    ...(OPERATION_PROVENANCE.get(authenticate)?.runtimeIdentities ?? []),
    ...(OPERATION_PROVENANCE.get(poll)?.runtimeIdentities ?? []),
  ]);
}

export function sharesConnectorRuntime(
  left: readonly object[],
  right: readonly object[],
): boolean {
  const identities = new Set(left);
  return right.some((identity) => identities.has(identity));
}

function uniqueObjects(values: readonly object[]): readonly object[] {
  return Object.freeze([...new Set(values)]);
}
