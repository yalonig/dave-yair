# inventory-sim

The customer's AWS account for this assignment: one account with about 2,000 resources, three regions (`us-east-1`, `eu-west-1`, `ap-southeast-2`) plus global resources. It runs on `http://localhost:4000` when you `docker compose up`. Data flows two ways:

- **Scan:** your backend calls the API below to list what's in the account. This is where paging, rate limits and errors happen.
- **Events:** the simulator calls your webhook when something changes.

It's unreliable on purpose. Expect 429s, 5xx errors and slow responses; duplicate, late and missing events; and a part of the account you can't read. Please don't change this folder: we review with our own copy and different settings.

## Resources

```json
{
  "arn": "arn:aws:ec2:us-east-1:784985674521:instance/i-e3093f9c5971a3e32",
  "id": "i-e3093f9c5971a3e32",
  "type": "ec2:instance",
  "region": "us-east-1",
  "accountId": "784985674521",
  "tags": { "Name": "orders-production-web-1", "Tier": "public" },
  "version": 1,
  "lastModified": "2025-12-19T20:53:27.000Z",
  "attributes": { "SubnetId": "subnet-53371fa57ea10f660", "SecurityGroups": [{ "GroupId": "sg-e2670ee65966beec1" }], "...": "..." }
}
```

- `attributes` use the AWS API field names (`IpPermissions`, `PublicAccessBlock`, `AttachedPolicies`, `Routes` and so on).
- Relationships are the ids inside `attributes`: an instance's subnet, security groups and instance profile, a profile's roles, a Lambda's role and VPC config, a database's security groups and subnets, a route table's associations.
- `version` goes up by one on every change, including deletion. Use it to tell newer from older.
- Types: `ec2:vpc`, `ec2:subnet`, `ec2:route-table`, `ec2:internet-gateway`, `ec2:security-group`, `ec2:instance`, `ec2:volume`, `ec2:address`, `rds:db-instance`, `lambda:function` (regional), and `s3:bucket`, `iam:role`, `iam:policy`, `iam:instance-profile` (global).

## API

| Call                                             | Returns                                                                                                                                                                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/resources?type=&region=&cursor=&limit=` | One page: `{ resources, nextCursor }`. `region` is required for regional types and not allowed for global ones. `limit` is 1 to 100 (default 50). Pass `nextCursor` back as `cursor`; `null` means the last page. |
| `GET /v1/resources/{arn}`                        | One resource                                                                                                                                                                                                      |

A full scan lists every type in every region (global types once), following `nextCursor` to the last page.

A 429 means wait the number of seconds in its `Retry-After` header. A 403 `AccessDenied` means you can't read that type in that region right now; other calls still work.

## Events

Each change is posted as JSON to `SIM_WEBHOOK_URL`. Answer with a 2xx within 2 seconds; otherwise it's retried after 1, 2, 4, 8 and 16 seconds, then dropped. Not every change sends an event.

Each request has `x-sim-event-id`, `x-sim-timestamp` and `x-sim-signature`. The signature is `v1=` followed by the hex HMAC-SHA256 of `{timestamp}.{raw body}`, keyed with `SIM_WEBHOOK_SECRET`.

Every event has `eventId`, `type`, `occurredAt`, `arn`, `resourceType`, `region`, `accountId` and `version`. The rest depends on the type:

| Type | Also has |
|---|---|
| `resource.created`, `resource.updated` | `resource`: the whole resource after the change |
| `iam.policy.attached`, `iam.policy.detached` | `policyArn` (and `arn` is the role) |
| `s3.bucket.policy.changed` | Nothing more: fetch the resource to see what changed |
| `resource.deleted` | Nothing more |

```json
{ "eventId": "evt_fc40b684675ba453c238", "type": "iam.policy.attached", "occurredAt": "2026-12-09T15:06:01.416Z", "arn": "arn:aws:iam::784985674521:role/orders-ci-deploy", "resourceType": "iam:role", "region": "global", "accountId": "784985674521", "version": 2, "policyArn": "arn:aws:iam::aws:policy/AdministratorAccess" }
```

## Settings

`.env` has the two you need: `SIM_WEBHOOK_URL` (where events go) and `SIM_WEBHOOK_SECRET` (the signature key). Apply a change with `docker compose up -d inventory-sim`.

## How the account changes

About once a minute for ten minutes or so, then it stops. To start over, run `docker compose restart inventory-sim`. That starts a new history (versions back to 1), so clear what your backend stored and scan again.
