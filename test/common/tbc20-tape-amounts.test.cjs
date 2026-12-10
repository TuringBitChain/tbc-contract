const test = require('node:test');
const assert = require('node:assert/strict');
const tbc = require('tbc-lib-js');
const {
  API, FT, TBC20LP, TBC20Stablecoin, TBC20StablecoinCodec, TBC20Standard, TokenValidator,
  buildUTXO, getFtBalanceFromTape,
} = require('../..');
const { ContractToken } = require('../../lib/util/common/contractToken');
const {
  getTbc20StandardPreTxData, getTbc20StandardPrePreTxArray,
} = require('../../lib/util/tbc20-standard/tbc20-standard-unlock');

const signBit = 1n << 63n;
const maxAmount = signBit - 1n;

function withRawSlot(tape, index, raw) {
  const bytes = Buffer.from(tape.toBuffer());
  bytes.writeBigUInt64LE(raw, 3 + index * 8);
  return bytes;
}

const formats = [
  {
    name: 'Standard',
    build: amounts => TBC20Standard.buildTape(amounts),
    parse: bytes => TBC20Standard.parseTape(bytes),
  },
  {
    name: 'Stablecoin',
    build: amounts => TBC20StablecoinCodec.buildTape({ amounts, tapeSize: 66, lockTime: 123 }),
    parse: bytes => TBC20StablecoinCodec.parseTape(bytes),
  },
  ...[false, true].map(timelocked => ({
    name: timelocked ? 'timelocked LP' : 'LP',
    build: amounts => TBC20LP.buildTape({ amounts, timelocked, tapeSize: 66, lockTime: timelocked ? 123 : 0 }),
    parse: bytes => TBC20LP.parseTape(bytes, { timelocked }),
  })),
];

for (const format of formats) {
  test(`${format.name} reads signed-magnitude zero and writes canonical zero`, () => {
    const amounts = [maxAmount, 0n, 17n, 0n, 0n, 0n];
    const canonical = format.build(amounts);
    const raw = withRawSlot(canonical, 1, signBit);
    const before = Buffer.from(raw);
    const parsed = format.parse(raw);
    assert.deepEqual(parsed.amounts, amounts);
    assert.equal(parsed.balance, maxAmount + 17n);
    assert.equal(getFtBalanceFromTape(raw.toString('hex')), parsed.balance);
    assert.equal(FT.getBalanceFromTape(raw.toString('hex')), parsed.balance);
    assert.deepEqual(raw, before);
    assert.deepEqual(format.build(parsed.amounts).toBuffer(), canonical.toBuffer());
    assert.deepEqual(canonical.toBuffer().subarray(11, 19), Buffer.alloc(8));

    const negative = withRawSlot(canonical, 5, signBit + 1n);
    assert.throws(() => format.parse(negative), /slot 5.*negative/);
    assert.throws(() => getFtBalanceFromTape(negative.toString('hex')), /slot 5.*negative/);
    for (const invalid of [-1n, signBit]) {
      assert.throws(() => format.build([invalid, 0n, 0n, 0n, 0n, 0n]));
    }
  });
}

test('transfer Tape builders canonicalize zero in serialized amount arguments', () => {
  const amounts = [0n, 0n, 0n, 42n, 0n, 0n];
  for (const [canonical, build] of [
    [TBC20Standard.buildTape(amounts), ContractToken.buildFTtransferTape],
    [TBC20StablecoinCodec.buildTape({ amounts, lockTime: 123, tapeSize: 66 }), TBC20Stablecoin.buildFtTransferTape],
  ]) {
    const raw = withRawSlot(canonical, 0, signBit);
    const result = build(raw.toString('hex'), raw.subarray(3, 51).toString('hex'));
    assert.deepEqual(result.toBuffer(), canonical.toBuffer());
  }
});

test('legacy FTape keeps its unsigned slot interpretation', () => {
  const slots = Buffer.alloc(48);
  slots.writeBigUInt64LE(signBit);
  const legacy = '006a30' + slots.toString('hex') + '054654617065';
  assert.equal(getFtBalanceFromTape(legacy), signBit);
  assert.equal(FT.getBalanceFromTape(legacy), signBit);
});

test('Standard proofs retain the original Tape and resolve only positive slots', async t => {
  const script = tbc.Script.fromASM('OP_TRUE');
  const source = new tbc.Transaction()
    .from({ txId: '11'.repeat(32), outputIndex: 0, script: script.toHex(), satoshis: 1000 })
    .addOutput(new tbc.Transaction.Output({ script, satoshis: 500 }));
  const code = TBC20Standard.instantiateCode({
    originalUTXO: { txId: source.hash, outputIndex: 0 },
    tapeSize: TBC20Standard.minTapeBytes,
    controller: Buffer.alloc(21),
  });
  const amounts = [17n, 0n, 0n, 0n, 0n, 0n];
  const raw = withRawSlot(TBC20Standard.buildTape(amounts), 5, signBit);
  function tokenTransaction(previous) {
    return new tbc.Transaction()
      .from(buildUTXO(previous, 0))
      .addOutput(new tbc.Transaction.Output({ script: code, satoshis: 500 }))
      .addOutput(new tbc.Transaction.Output({ script: tbc.Script.fromBuffer(raw), satoshis: 0 }));
  }
  const parent = tokenTransaction(source);
  const root = tokenTransaction(parent);
  assert.equal(TBC20Standard.buildUtxo(parent, 0).ftBalance, 17n);
  assert.equal(buildUTXO(parent, 0, true).ftBalance, 17n);
  const proof = getTbc20StandardPreTxData(parent, 0);
  assert.deepEqual(proof.outputsGotData.tape.lockingScript, raw);
  const lookups = [];
  const ancestors = getTbc20StandardPrePreTxArray(parent, 0, txid => {
    lookups.push(txid);
    return source;
  });
  assert.deepEqual(lookups, [source.hash]);
  assert.ok(ancestors[5].vlio.length > 0);
  assert.equal(ancestors[0].vlio.length, 0);

  const history = new Map([[source.hash, source], [parent.hash, parent]]);
  t.mock.method(API, 'fetchTXraw', async txid => history.get(txid));
  const report = await TokenValidator.validateOnChainTransaction({ transaction: root, network: 'testnet' });
  assert.equal(report.status, 'VALID', JSON.stringify(report.issues));
  assert.deepEqual(report.matrix, [amounts]);
  assert.equal(report.ancestorEdges.length, 1);
});
