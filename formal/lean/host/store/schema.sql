CREATE TABLE store_version (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL
) STRICT;

CREATE TABLE definitions (
  tenant TEXT NOT NULL, environment TEXT NOT NULL,
  profile TEXT NOT NULL, fingerprint TEXT NOT NULL,
  machine TEXT NOT NULL, version TEXT NOT NULL,
  authored TEXT NOT NULL, bindings TEXT NOT NULL, artifact TEXT NOT NULL,
  PRIMARY KEY(tenant,environment,profile,fingerprint),
  UNIQUE(tenant,environment,machine,version)
) STRICT;

CREATE TABLE heads (
  tenant TEXT NOT NULL, environment TEXT NOT NULL, ref TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK(epoch BETWEEN 1 AND 9007199254740991),
  revision INTEGER NOT NULL CHECK(revision BETWEEN 0 AND 9007199254740991),
  position INTEGER NOT NULL CHECK(position BETWEEN revision AND 9007199254740991),
  profile TEXT NOT NULL, fingerprint TEXT NOT NULL, timeline TEXT NOT NULL,
  snapshot TEXT NOT NULL, projection TEXT NOT NULL,
  origin_ms INTEGER NOT NULL CHECK(origin_ms>=0), tick_ms INTEGER NOT NULL CHECK(tick_ms>0),
  PRIMARY KEY(tenant,environment,ref),
  FOREIGN KEY(tenant,environment,profile,fingerprint) REFERENCES definitions
) STRICT;

CREATE TABLE journal (
  tenant TEXT NOT NULL, environment TEXT NOT NULL, ref TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position>=0), revision INTEGER NOT NULL CHECK(revision>=0),
  kind TEXT NOT NULL CHECK(kind IN ('entry','order-1-to-2','booking-recovery')),
  outcome TEXT NOT NULL, evidence TEXT NOT NULL,
  PRIMARY KEY(tenant,environment,ref,position),
  FOREIGN KEY(tenant,environment,ref) REFERENCES heads
) STRICT;

CREATE UNIQUE INDEX accepted_revision ON journal(tenant,environment,ref,revision) WHERE outcome='accepted';

CREATE TABLE receipts (
  tenant TEXT NOT NULL, environment TEXT NOT NULL, ref TEXT NOT NULL,
  principal TEXT NOT NULL, command_id TEXT NOT NULL,
  request TEXT NOT NULL, status INTEGER NOT NULL CHECK(status IN (200,409)), response TEXT NOT NULL,
  PRIMARY KEY(tenant,environment,ref,principal,command_id),
  FOREIGN KEY(tenant,environment,ref) REFERENCES heads
) STRICT;

CREATE TABLE audit (
  seq INTEGER PRIMARY KEY, tenant TEXT NOT NULL, environment TEXT NOT NULL, ref TEXT NOT NULL,
  principal TEXT NOT NULL, action TEXT NOT NULL, cause TEXT NOT NULL, outcome TEXT NOT NULL
) STRICT;

CREATE TABLE directory (
  tenant TEXT NOT NULL, environment TEXT NOT NULL, ref TEXT NOT NULL,
  machine TEXT NOT NULL, version TEXT NOT NULL, epoch INTEGER NOT NULL, projection TEXT NOT NULL,
  PRIMARY KEY(tenant,environment,ref), FOREIGN KEY(tenant,environment,ref) REFERENCES heads
) STRICT;

CREATE INDEX family ON directory(tenant,environment,machine,ref);

CREATE INDEX business_version ON directory(tenant,environment,machine,version,ref);

CREATE TABLE dimensions (
  tenant TEXT NOT NULL, environment TEXT NOT NULL, ref TEXT NOT NULL,
  machine TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY(tenant,environment,ref,field,value),
  FOREIGN KEY(tenant,environment,ref) REFERENCES directory
) STRICT;

CREATE INDEX dimension ON dimensions(tenant,environment,machine,field,value,ref);

CREATE TABLE feed (
  tenant TEXT NOT NULL, environment TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK(seq BETWEEN 1 AND 9007199254740991),
  ref TEXT NOT NULL, epoch INTEGER NOT NULL, revision INTEGER NOT NULL,
  before_projection TEXT, projection TEXT NOT NULL,
  PRIMARY KEY(tenant,environment,seq), UNIQUE(tenant,environment,ref,epoch,revision),
  FOREIGN KEY(tenant,environment,ref) REFERENCES heads
) STRICT;

CREATE INDEX history_cut ON feed(tenant,environment,ref,seq);

CREATE TABLE cursors (
  token TEXT PRIMARY KEY, tenant TEXT NOT NULL, environment TEXT NOT NULL,
  principal TEXT NOT NULL, policy TEXT NOT NULL, view TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('subscribe','watch','find')),
  target TEXT NOT NULL, window_size INTEGER NOT NULL CHECK(window_size BETWEEN 1 AND 50),
  cut INTEGER NOT NULL CHECK(cut>=0), after_ref TEXT NOT NULL
) STRICT;

CREATE TABLE timers (
  tenant TEXT NOT NULL, environment TEXT NOT NULL, ref TEXT NOT NULL,
  occurrence INTEGER NOT NULL CHECK(occurrence>0), deadline INTEGER NOT NULL CHECK(deadline>=0),
  timer TEXT NOT NULL, PRIMARY KEY(tenant,environment,ref,occurrence),
  FOREIGN KEY(tenant,environment,ref) REFERENCES heads
) STRICT;

CREATE INDEX due ON timers(tenant,environment,ref,deadline,occurrence);

CREATE TABLE outbox (
  effect TEXT PRIMARY KEY, tenant TEXT NOT NULL, environment TEXT NOT NULL, ref TEXT NOT NULL,
  epoch INTEGER NOT NULL, revision INTEGER NOT NULL, actor INTEGER NOT NULL, ordinal INTEGER NOT NULL,
  timeline TEXT NOT NULL, invocation TEXT NOT NULL, generation INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('invoke','stop')), src TEXT NOT NULL,
  adapter TEXT NOT NULL, request TEXT NOT NULL, intent TEXT NOT NULL,
  UNIQUE(tenant,environment,ref,epoch,revision,actor,ordinal),
  UNIQUE(tenant,environment,ref,epoch,actor,invocation,generation,kind),
  FOREIGN KEY(tenant,environment,ref) REFERENCES heads
) STRICT;

CREATE TABLE work (
  effect TEXT PRIMARY KEY REFERENCES outbox,
  status TEXT NOT NULL CHECK(status IN ('pending','claimed','lookup','paused','stopped','complete')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 9007199254740991),
  claim TEXT, expires_ms INTEGER,
  CHECK((status='claimed')=(claim IS NOT NULL)), CHECK((claim IS NULL)=(expires_ms IS NULL))
) STRICT;

CREATE INDEX dispatch ON work(status,expires_ms);

CREATE TABLE claims (
  effect TEXT NOT NULL REFERENCES work, attempt INTEGER NOT NULL, claim TEXT NOT NULL,
  expires_ms INTEGER NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('dispatch','lookup')),
  PRIMARY KEY(effect,attempt), UNIQUE(effect,claim)
) STRICT;

CREATE TABLE inbox (
  seq INTEGER PRIMARY KEY, effect TEXT NOT NULL REFERENCES outbox, provider_event TEXT NOT NULL,
  evidence TEXT NOT NULL, cause TEXT NOT NULL, consumed_position INTEGER CHECK(consumed_position>=0),
  reconciliation TEXT NOT NULL CHECK(reconciliation IN ('pending','applied','review','resolved')),
  UNIQUE(effect,provider_event)
) STRICT;

CREATE INDEX ready_inputs ON inbox(seq) WHERE consumed_position IS NULL;

CREATE INDEX review_inputs ON inbox(reconciliation,seq);

CREATE TABLE recovery (
  tenant TEXT NOT NULL, environment TEXT NOT NULL, ref TEXT NOT NULL,
  principal TEXT NOT NULL, command_id TEXT NOT NULL,
  approval TEXT NOT NULL, identity TEXT NOT NULL, accepted_ms INTEGER NOT NULL CHECK(accepted_ms>=0),
  phase TEXT NOT NULL CHECK(phase IN ('fenced','released','corrected','needsReview','resumed')),
  epoch INTEGER NOT NULL, revision INTEGER NOT NULL, position INTEGER NOT NULL, reason TEXT,
  PRIMARY KEY(tenant,environment,ref),
  FOREIGN KEY(tenant,environment,ref,principal,command_id) REFERENCES receipts,
  FOREIGN KEY(tenant,environment,ref,position) REFERENCES journal,
  CHECK((phase='needsReview')=(reason IS NOT NULL))
) STRICT;

CREATE VIEW unfenced_outbox AS SELECT o.* FROM outbox o WHERE NOT EXISTS (
  SELECT 1 FROM recovery r WHERE r.tenant=o.tenant AND r.environment=o.environment
    AND r.ref=o.ref AND r.phase!='resumed'
);

CREATE TABLE remedies (
  tenant TEXT NOT NULL, environment TEXT NOT NULL, ref TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal IN (0,1)), effect TEXT PRIMARY KEY,
  forward_effect TEXT NOT NULL UNIQUE REFERENCES outbox, adapter TEXT NOT NULL, request TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','claimed','lookup','complete','review')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 9007199254740991),
  claim TEXT, expires_ms INTEGER, outcome TEXT,
  UNIQUE(tenant,environment,ref,ordinal),
  FOREIGN KEY(tenant,environment,ref) REFERENCES recovery,
  CHECK((status='claimed')=(claim IS NOT NULL)), CHECK((claim IS NULL)=(expires_ms IS NULL))
) STRICT;

CREATE TABLE remedy_claims (
  effect TEXT NOT NULL REFERENCES remedies, attempt INTEGER NOT NULL, claim TEXT NOT NULL,
  expires_ms INTEGER NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('dispatch','lookup')),
  PRIMARY KEY(effect,attempt), UNIQUE(effect,claim)
) STRICT;

CREATE TABLE remedy_facts (
  seq INTEGER PRIMARY KEY, effect TEXT NOT NULL REFERENCES remedies, attempt INTEGER NOT NULL,
  provider_event TEXT NOT NULL, evidence TEXT NOT NULL,
  FOREIGN KEY(effect,attempt) REFERENCES remedy_claims, UNIQUE(effect,provider_event)
) STRICT;
