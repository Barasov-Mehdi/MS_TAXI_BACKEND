web: node --max-semi-space-size=32 --max-old-space-size=$(( ${MEMORY_AVAILABLE:-1024} / 2 )) src/cluster.js
release: node scripts/sync-indexes.js
yuk: node scripts/loadtest/yuk.js
