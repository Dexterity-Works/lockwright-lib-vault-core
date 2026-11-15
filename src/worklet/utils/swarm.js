// No blind relays. relayThrough stays [] so Hyperswarm keeps its current
// connect and retry behaviour. To add relays, run our own Hyperconf feed.
export async function getConfig() {
  return {
    current: {
      version: 0,
      blindRelays: [],
      blindPeers: []
    }
  }
}
