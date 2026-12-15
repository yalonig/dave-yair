import { arr, obj, str } from '../../resource-types/resource-type';
import { AccountModel, ModelResource } from '../account-model';
import { Detector, DetectedProblem } from '../detector';

/**
 * An instance is in a public subnet when the route table that governs its
 * subnet sends internet traffic (0.0.0.0/0 or ::/0) to an internet gateway
 * through an active route. Which table governs a subnet, as VPC decides:
 * the one explicitly associated with it, otherwise the VPC's MAIN table.
 *
 * Not consulted: MapPublicIpOnLaunch (it assigns IPs, it does not route),
 * NAT gateway routes (outbound only), and of course names and tags.
 * Terminated instances are skipped.
 *
 * The verdict rests on other resources: the subnet and the VPC's route tables
 * (all of them, since associations decide which one governs). If any of those
 * is a stale copy (its slice became unreadable after we read it), the instance
 * is undetermined: an open finding stays as it is and none is opened on old data.
 */
export const instanceInPublicSubnet: Detector = {
  kind: 'ec2-instance-in-public-subnet',
  title: 'EC2 instance runs in a public subnet',
  severity: 'high',
  resourceTypes: ['ec2:instance'],
  detect(model) {
    const problems: DetectedProblem[] = [];
    const undetermined: string[] = [];
    const tables = routeTablesByVpc(model);

    for (const instance of model.ofType('ec2:instance')) {
      const a = instance.attributes;
      const state = str(obj(a.State).Name);
      if (state === 'terminated' || state === 'shutting-down') continue;

      const subnetId = str(a.SubnetId);
      if (!subnetId) continue; // EC2-Classic or not in a VPC: no subnet to judge
      const subnet = model.find(subnetId);
      const vpcId = str(subnet?.attributes.VpcId) ?? str(a.VpcId);
      const governing = vpcId ? governingTable(tables.get(vpcId) ?? [], subnetId) : undefined;
      if (!subnet || !governing) {
        undetermined.push(instance.arn); // cannot see the subnet or its routing: no verdict
        continue;
      }
      if (model.isStale(subnet) || (tables.get(vpcId!) ?? []).some((t) => model.isStale(t))) {
        undetermined.push(instance.arn); // its routing may have changed since we lost access
        continue;
      }
      const route = internetRoute(governing.table);
      if (!route) continue;
      problems.push({
        arn: instance.arn,
        details: {
          instanceId: instance.id,
          subnetId,
          routeTableId: governing.table.id,
          association: governing.via,
          route,
          publicIp: str(a.PublicIpAddress) ?? null,
        },
      });
    }
    return { problems, undetermined };
  },
};

function routeTablesByVpc(model: AccountModel): Map<string, ModelResource[]> {
  const byVpc = new Map<string, ModelResource[]>();
  for (const t of model.ofType('ec2:route-table')) {
    const vpc = str(t.attributes.VpcId);
    if (vpc) (byVpc.get(vpc) ?? byVpc.set(vpc, []).get(vpc)!).push(t);
  }
  return byVpc;
}

function governingTable(tables: ModelResource[], subnetId: string): { table: ModelResource; via: 'explicit' | 'main' } | undefined {
  const explicit = tables.find((t) => arr(t.attributes.Associations).some((x) => obj(x).SubnetId === subnetId));
  if (explicit) return { table: explicit, via: 'explicit' };
  const main = tables.find((t) => arr(t.attributes.Associations).some((x) => obj(x).Main === true));
  return main ? { table: main, via: 'main' } : undefined;
}

function internetRoute(table: ModelResource): { destination: string; gatewayId: string } | undefined {
  for (const r of arr(table.attributes.Routes).map(obj)) {
    const destination = str(r.DestinationCidrBlock) ?? str(r.DestinationIpv6CidrBlock);
    const gatewayId = str(r.GatewayId);
    const active = r.State === undefined || r.State === 'active'; // 'blackhole' = gateway gone
    if ((destination === '0.0.0.0/0' || destination === '::/0') && gatewayId?.startsWith('igw-') && active) {
      return { destination, gatewayId };
    }
  }
  return undefined;
}
