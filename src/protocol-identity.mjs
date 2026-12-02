import { keccak256 } from 'ethers';

const SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
// Observation baseline, NOT an assertion that this bytecode has been audited.
const BASELINE = [
  ['0x4D1D808a081FdAc440703b3765FC61f8028C06B8', '0x364583cf53d8cdcb25073e8225fd9c7757ea2d3c', '0x6288cae9458f32e096c6ed3764b3a56d77df0585cfe625591b885bfc926e307e'],
  ['0x9E68F61E2615cc1D2C4a2D0026bFc1EBFdf68C1b', '0x8241e968e3306055fa57cf654f2de74fb5e45919', '0xf81855fa1d0dae48d26e4f2007db561707e5940fa0d3d0f613a0018e560c8af3'],
  ['0x6C5352E15A8327C3F44898FE220100Edc2989C58', '0x30c5503dbe958cb126ad04e3a204f3931e972942', '0x4da038518ae19dbd2cc29e7f2c311fe670a25ae123f997555c85db8878a3f2f0'],
  // Revalidated on a real-state local fork, 2026-11-01; see current-fork-results-20261101.json.
  ['0xb975Fd9B03fF440d6a43a52A7F072154CB520a4B', '0xcc45f1054a0f79ef0cf4bb2de618268177c84834', '0xd4d444fbded34371314fc2e1ba237f9951504d0b559800135f1f9ba6fe10bae5'],
];

export async function verifyContractIdentity(provider, blockTag, gate) {
  if (gate.toLowerCase() !== BASELINE[3][0].toLowerCase()) throw new Error('BurnGate 地址已变化');
  await Promise.all(BASELINE.map(async ([proxy, implementation, codeHash]) => {
    const word = await provider.getStorage(proxy, SLOT, blockTag);
    const actual = '0x' + word.slice(-40);
    if (actual.toLowerCase() !== implementation) throw new Error(`合约实现已变化：${proxy}`);
    const code = await provider.getCode(actual, blockTag);
    if (keccak256(code) !== codeHash) throw new Error(`合约代码哈希已变化：${proxy}`);
  }));
}
