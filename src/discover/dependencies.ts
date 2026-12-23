// Mandatory components from the cited service contracts. An optional integration example cannot create an edge.
const requiredProducts = [
  { feature: "object-event-notifications", product: "queues", capability: "async-messaging" },
  { feature: "iceberg-analytics", product: "basin-catalog", capability: "iceberg-catalog" },
  { feature: "iceberg-analytics", product: "r2", capability: "object-storage" },
  { feature: "iceberg-catalog", product: "r2", capability: "object-storage" },
  { feature: "streaming-ingestion", product: "r2", capability: "object-storage" },
  { feature: "public-web-search", product: "ai-gateway", capability: "web-search-routing" },
  { feature: "web-search-routing", product: "web-search", capability: "public-web-search" },
];

export const dependencies = (required: ReadonlySet<string>) => requiredProducts.filter(r => required.has(r.feature));
