import { getTableName } from "drizzle-orm";
import { humanCryptoDevices, namespaceCryptoHeads } from "./crypto-storage";

// Migration-only bindings. The product trigger consumes only OLD/NEW access
// coordinates and never queries restricted storage or returns any key material.
const namespace = getTableName(namespaceCryptoHeads);
const device = getTableName(humanCryptoDevices);

export const protectedAuthoritySources = {
  namespace: {
    trigger: [namespace, "AFTER INSERT OR DELETE OR UPDATE OF namespace_id, access_revision, binding_hash, domain_id, domain_epoch, writes_paused", "source"],
    branch: `  ELSIF TG_TABLE_NAME = '${namespace}' THEN
    IF TG_OP = 'UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NEW; END IF;
    leaves := ARRAY[OLD.namespace_id, NEW.namespace_id];`,
  },
  device: {
    trigger: [device, "AFTER INSERT OR DELETE OR UPDATE OF user_id, state, membership_state, device_generation, membership_security_revision, membership_epoch", "source"],
    branch: `  ELSIF TG_TABLE_NAME = '${device}' THEN
    IF TG_OP = 'UPDATE' AND
      ROW(OLD.user_id, OLD.state, OLD.membership_state, OLD.device_generation,
          OLD.membership_security_revision, OLD.membership_epoch) IS NOT DISTINCT FROM
      ROW(NEW.user_id, NEW.state, NEW.membership_state, NEW.device_generation,
          NEW.membership_security_revision, NEW.membership_epoch) THEN RETURN NEW; END IF;
    humans := ARRAY[OLD.user_id, NEW.user_id];`,
  },
} as const;
