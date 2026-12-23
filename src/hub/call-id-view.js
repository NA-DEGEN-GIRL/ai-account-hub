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
