// Keep worker claims and queue age probes on the same partial indexes (migration 004).
module.exports = {
  streams: { filter: "event_type NOT IN ('charge','refund')", size: 16 },
  charges: { filter: "event_type IN ('charge','refund')", size: 4 },
};
