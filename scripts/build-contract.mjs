import fs from 'node:fs';
import solc from 'solc';

const file = 'WeeklyBurnOperator.sol';
const input = {
  language: 'Solidity',
  sources: { [file]: { content: fs.readFileSync(new URL(`../contracts/${file}`, import.meta.url), 'utf8') } },
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: 'paris',
    outputSelection: { '*': { '': ['ast'], '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object', 'evm.deployedBytecode.immutableReferences'] } },
  },
};
const compiled = JSON.parse(solc.compile(JSON.stringify(input)));
for (const item of compiled.errors ?? []) console.error(item.formattedMessage);
if ((compiled.errors ?? []).some(item => item.severity === 'error')) process.exit(1);
const output = compiled.contracts[file].WeeklyBurnOperator;
const declaration = compiled.sources[file].ast.nodes.find(node => node.name === 'WeeklyBurnOperator');
const references = Object.fromEntries(declaration.nodes.filter(node => node.mutability === 'immutable').map(node => [node.name, output.evm.deployedBytecode.immutableReferences[node.id]]));
fs.writeFileSync(new URL('../contracts/WeeklyBurnOperator.json', import.meta.url), JSON.stringify({
  compiler: solc.version(), abi: output.abi,
  bytecode: `0x${output.evm.bytecode.object}`,
  runtimeTemplate: `0x${output.evm.deployedBytecode.object}`,
  immutableReferences: references,
}, null, 2) + '\n');
