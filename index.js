import { DHT } from "./dhtNode.js";
import { toHex, fromHex } from "./utils.js";
import { createTorrent, parseMagnet } from "./magnet.js";
export { DHT, toHex, fromHex, createTorrent, parseMagnet };
window.toHex = toHex;
window.fromHex = fromHex;