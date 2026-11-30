# Fact-store capacity estimates

Use actual SQLite growth per retained record after indexes and storage overhead. A sizing model is:

`physical bytes ≈ events/day × retention days × observed bytes/event + hot rollups + baseline/identity state + working headroom`

The table assumes **250 bytes per stored event**, including illustrative row and index overhead, and **30 days of retained data**. The estimate covers retained exposures and outcomes and uses an assumed physical row width. Interleaving impressions or context-heavy records can be much larger.

| Events per day for one run | 30-day footprint | Days to 10 GB at that rate, before headroom |
|---:|---:|---:|
| 100,000 | 0.75 GB | 400 |
| 1,000,000 | 7.5 GB | 40 |
| 5,000,000 | 37.5 GB | 8 |
| 10,000,000 | 75 GB | 4 |

For one million events/day, a 6 GB planning target would be about 24 days at this assumed row width. If the measured row grows to 500 bytes, the same target falls to about 12 days. Measure `sql.databaseSize` using representative events and indexes, after initial load and after retention has cycled. Measure sustained batch throughput, concurrent ingestion and report latency, and rows scanned/written. A secondary index adds write work, and deleting expired rows also incurs writes. [SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) · [DO pricing and row accounting](https://developers.cloudflare.com/durable-objects/platform/pricing/)
See [sharding and exports](contracts/flows.md#sharding-and-exports) for the data movement contract when a run outgrows one object.
