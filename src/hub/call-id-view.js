// Render only known account references. Prompts, paths, session names and
// the original records must stay unchanged even when they contain an ID.
export function callIdView(hub) {
  const names = hub.callIds();
  const id = (value) => names.get(value) ?? value;
  return {
    account: (row) => ({ ...row, id: id(row.id) }),
    route: (row) => ({ ...row, order: row.order.map(id) }),
    record: (row) => (row.accountId ? { ...row, accountId: id(row.accountId) } : row),
  };
}

// File-backed requests outlive the account that wrote them. Resolve the
// registration and its public name together, only for rows being returned.
export function requestOwners(hub) {
  const registered = hub.db.prepare(
    "SELECT a.id, r.registration, s.at AS firstSeen, coalesce(c.callId, a.id) AS callId " +
      "FROM account a JOIN account_registration r ON r.accountId=a.id " +
      "LEFT JOIN account_registration_seen s ON s.accountId=a.id " +
      "LEFT JOIN account_call_id c ON c.accountId=a.id AND c.active=1 " +
      "WHERE a.id=? AND a.provider=? AND a.mode!='archived'",
  );
  const archived = hub.db.prepare(
    "SELECT accountId AS id, accountId AS callId FROM archived_video WHERE nonce=?",
  );
  return (row) => {
    if (
      typeof row.accountId !== "string" ||
      typeof row.provider !== "string" ||
      typeof row.nonce !== "string"
    )
      return null;
    const owner = registered.get(row.accountId, row.provider);
    const identity = owner ? { id: owner.id, callId: owner.callId } : null;
    // Check the immutable archive last, in case another process just deleted
    // the owner and registered a replacement between the two lookups.
    if (row.mode === "video") return archived.get(row.nonce) ?? identity;
    if (!owner) return null;
    if (row.accountRegistration !== undefined)
      return row.accountRegistration === owner.registration ? identity : null;
    // An equal timestamp cannot establish the order of registration and
    // request creation, especially when an ID is reused in one millisecond.
    const started = typeof row.startedAt === "string" ? Date.parse(row.startedAt) : NaN;
    return owner.firstSeen > 0 && owner.firstSeen < started ? identity : null;
  };
}
