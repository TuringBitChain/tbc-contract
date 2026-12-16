'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const tbc = require('tbc-lib-js');
const {
  TBC20Standard,
  TBC20LP,
  TBCAMMFF,
  privateKeySigner,
  decodePoolFFTape,
  detectPoolVersion,
  detectContractVersion,
  validateTbcAmmTransaction,
} = require('../..');
const { encodePoolFFTape } = require('../../lib/util/tbc-amm-ff/codec');
const { quoteFFAddLP, quoteFFRemoveLP, quoteFFSwap } = require('../../lib/util/tbc-amm-ff/math');
const key = (n) => new tbc.PrivateKey(n.toString(16).padStart(64, '0'));
const owner = key(111),
  funder = key(112),
  fee = key(113);
const address = owner.toAddress().toString(),
  feeAddress = fee.toAddress().toString();
const signer = privateKeySigner(owner);
const members = Array.from({ length: 5 }, (_, i) => key(120 + i));
const pubKeyHash = (k) => k.toAddress().hashBuffer.toString('hex');
const feeRates = { lpFeeRate: 100, taxFeeRate: 0, serviceProviderFeeRate: 50, protocolFeeRate: 150 };
const A = 5_000_000n,
  B = 20_000_000n;
const arg = (n) => ({ incrementFtARaw: A * n, incrementFtBRaw: B * n });

function fixture({
  kind = 'plain',
  size = 61,
  supplyA = 100000000n,
  supplyB = 100000000n,
  tag = '服务商',
  rates = feeRates,
  dust = 10n,
  controllers = [],
} = {}) {
  const chain = new Map();
  const root = new tbc.Transaction();
  root.uncheckedAddInput(
    new tbc.Transaction.Input({
      prevTxId: Buffer.alloc(32, 0xa1),
      outputIndex: 0,
      sequenceNumber: 0xffffffff,
      script: new tbc.Script(),
    })
  );
  for (let i = 0; i < 20; ++i)
    root.addOutput(
      new tbc.Transaction.Output({
        script: tbc.Script.buildPublicKeyHashOut((i < 2 ? owner : funder).toAddress()),
        satoshis: 1000000,
      })
    );
  const register = (tx) => {
    chain.set(tx.id, tx);
    return tx;
  };
  register(root);
  function token(i, supply, bytes) {
    const extensionData = Buffer.concat([Buffer.alloc(bytes - 61), Buffer.from([9])]);
    if (bytes >= 63) {
      extensionData[0] = bytes - 62;
      extensionData[1] = i + 1;
    }
    const mint = new TBC20Standard({ extensionData }).mint(owner, address, supply, {
      txId: root.id,
      outputIndex: i,
      script: root.outputs[i].script.toHex(),
      satoshis: root.outputs[i].satoshis,
    });
    register(mint.sourceTransaction);
    return register(mint.transaction);
  }
  const a = token(0, supplyA, size),
    b = token(1, supplyB, size);
  const locked = controllers.length > 0;
  const hashes = controllers.map(pubKeyHash);
  const config = {
    ftAGenesisTx: a,
    ftBGenesisTx: b,
    feeAddress,
    serviceProviderTag: tag,
    lp: { kind },
    authorization: locked ? { kind: 'controller', controllerPubKeyHashes: hashes } : undefined,
    ...rates,
  };
  const amm = new TBCAMMFF(config);
  let next = 2;
  let nextController = 0;
  const funding = () => ({ parentTx: root, outputIndex: next++, signer: privateKeySigner(funder) });
  const asset = (parentTx, outputIndex) => ({ parentTx, outputIndex, signer, ancestors: chain });
  const inputs = (parentTx) => ({
    pool: { parentTx, ancestorTx: chain.get(parentTx.inputs[0].prevTxId.toString('hex')) },
    poolFTA: { signer, ancestors: chain },
    poolFTB: asset(parentTx, 4),
    controllerSigner: locked ? privateKeySigner(controllers[nextController++ % controllers.length]) : undefined,
    funding: funding(),
    feePolicy: { changeDustSat: dust },
  });
  const spent = new Set();
  function check(result, leaves) {
    const tx = result.transaction;
    assert(result.validation.success && result.validation.valueConserved);
    assert(result.validation.inputs.every((i) => i.stackDepth === 1));
    assert.equal(result.txraw, tx.uncheckedSerialize());
    assert.equal(result.txid, tx.id);
    assert(result.reservedBytes >= result.txraw.length / 2);
    for (const input of tx.inputs) {
      const ref = input.prevTxId.toString('hex') + ':' + input.outputIndex;
      assert(!spent.has(ref), ref);
      spent.add(ref);
    }
    if (leaves) {
      assert.equal(tx.inputs[0].script.chunks.length, leaves + (locked ? 2 : 0));
      if (locked) {
        const [sig, pub] = tx.inputs[0].script.chunks;
        assert.equal(sig.buf.at(-1), 0x41);
        assert.equal(pub.buf.length, 33);
        assert(hashes.includes(tbc.crypto.Hash.sha256ripemd160(pub.buf).toString('hex')));
      }
      assert.equal(tx.inputs.length, leaves === 96 ? 6 : 5);
      assert.deepEqual(
        tx.inputs.slice(-3, -1).map((i) => i.outputIndex),
        [2, 4]
      );
      for (const k of Object.keys(result.quote.nextState))
        assert.equal(result.nextState[k], result.quote.nextState[k]);
    }
    if (result.nextState) {
      assert.equal(tx.outputs[0].satoshis, 1500);
      const bytes = tx.outputs[1].script.toBuffer();
      assert.equal(bytes.length, 236);
      const tape = result.nextState.tape;
      assert.equal(tape.ftAContractId, a.id);
      assert.equal(tape.ftBContractId, b.id);
      assert.deepEqual(result.nextState.controllerPubKeyHashes, [...hashes].sort());
      assert.equal(tape.withSwapHashLock, locked);
      assert.equal(tape.withLpLocktime, kind === 'timelocked');
      assert.equal(tape.withLpHashLock, locked);
      const variant = locked ? 'controller' : 'public';
      assert.equal(tape.variant, kind === 'timelocked' ? variant + '-timelocked' : variant);
      assert.equal(tape.flag, 'POOLFFTAPE');
      assert.deepEqual(tape.feeAddress, fee.toAddress().hashBuffer);
      assert.deepEqual(tape.suffixData, bytes.subarray(130, 225));
      assert.equal(tape.suffixData.length, 95);
      if (leaves) {
        const parent = chain.get(tx.inputs[0].prevTxId.toString('hex'));
        assert.equal(tx.outputs[0].script.toHex(), parent.outputs[0].script.toHex());
        assert.deepEqual(tape.suffixData, parent.outputs[1].script.toBuffer().subarray(130, 225));
      }
      assert.deepEqual(result.nextState.serviceProviderTag, Buffer.from(tag));
      assert.equal(result.nextState.withLpLocktime, kind === 'timelocked');
      assert.equal(result.nextState.feeAddress, feeAddress);
    }
    for (const out of result.layout?.assetOutputs ?? []) {
      assert.equal(tx.outputs[out.codeVout].satoshis, 500);
      assert.equal(tx.outputs[out.tapeVout].satoshis, 0);
      const tape = tx.outputs[out.tapeVout].script;
      const parsed =
        out.family === 'tbc20-standard'
          ? TBC20Standard.parseTape(tape)
          : TBC20LP.parseTape(tape, { tapeSize: size, timelocked: kind === 'timelocked' });
      assert.deepEqual(parsed.amounts, out.amountsByInput);
      assert.equal(parsed.balance, out.amountRaw);
    }
    return register(tx);
  }
  async function mint() {
    const minted = await amm.mintTbcAmmFF({ funding: funding() });
    assert.deepEqual(minted.transactions, [minted.source.transaction, minted.transaction]);
    check(minted.source);
    return check(minted);
  }
  const first = (tx) => ({
    ...inputs(tx),
    ...arg(1n),
    userFTA: asset(a, 0),
    userFTB: asset(b, 0),
    lpReceiverAddress: address,
    lpLockTime: kind === 'timelocked' ? 100 : undefined,
  });
  return { config, amm, a, b, asset, inputs, mint, first, check, funding, chain };
}

for (const controllerCount of [0, 1, 2, 3, 4, 5]) {
  lifecycle(controllerCount, 'plain', 61, '服务商');
  lifecycle(controllerCount, 'timelocked', 66, Buffer.alloc(76, 0x61));
}

function lifecycle(controllerCount, kind, size, tag) {
  test(kind + ' FT/FT lifecycle with ' + controllerCount + ' controller(s)', async () => {
    const controllers = members.slice(0, controllerCount);
    const { amm, a, b, asset, inputs, mint, first, check } = fixture({ kind, size, tag, controllers });
    const tx = await mint();
    for (const detect of [detectPoolVersion, detectContractVersion])
      assert.equal(detect(tx.outputs[0].script).sdk, 'TBCAMMFF');
    assert.equal(detectPoolVersion(tx.outputs[1].script), null);
    const recovered = TBCAMMFF.fromPool(tx, a, b);
    assert.deepEqual(recovered.readPoolState(tx), amm.readPoolState(tx));
    const q = amm.quoteAddLP(tx, arg(1n));
    assert.deepEqual(q, amm.quoteAddLP(tx, A, B));
    assert.equal(q.ftLpIncrementRaw, 10000000n);
    const options = first(tx);
    // External signing needs only a public key during preparation.
    if (controllerCount) options.controllerSigner = { publicKey: controllers[0].publicKey.toBuffer() };
    const prepared = recovered.prepareAddLP({ ...options, expectedSnapshotHash: q.snapshotHash });
    assert.deepEqual(prepared.layout.inputRoles, [
      'pool-controller',
      'user-ft-a',
      'user-ft-b',
      'pool-ft-a',
      'pool-ft-b',
      'funding',
    ]);
    const signatures = await Promise.all(
      prepared.signingRequests.map(async (request) => ({
        inputIndex: request.inputIndex,
        publicKey: request.publicKey,
        signature: await privateKeySigner(
          request.role === 'funding' ? funder : request.role === 'pool-controller' ? controllers[0] : owner
        ).sign(request),
      }))
    );
    assert.equal(signatures.length, controllerCount ? 6 : 5);
    if (controllerCount) {
      assert.equal(prepared.signingRequests[0].role, 'pool-controller');
      assert.equal(signatures[0].inputIndex, 0);
      assert.throws(() => prepared.finalize(signatures.slice(1)), /missing signature for input 0/);
    }
    const add = check(prepared.finalize(signatures), 96);
    const buy = await amm.swapFTA({
      ...inputs(add),
      userFTB: asset(add, 10),
      inputFtBRaw: 1000000n,
      minFtAOutRaw: 230953n,
      receiverAddress: address,
    });
    assert.equal(buy.quote.grossOutRaw, 238095n);
    assert.equal(buy.quote.outputRaw, 230953n);
    assert.equal(buy.quote.fees.serviceFeeRaw, 4762n);
    assert.equal(buy.nextState.actualFtAAmount - buy.nextState.ftAAmount, 2380n);
    assert.deepEqual(
      buy.transaction.outputs[8].script.chunks.at(-2).buf,
      TBC20Standard.addressController(feeAddress)
    );
    const bought = check(buy, 88);
    const sell = await amm.swapFTB({
      ...inputs(bought),
      userFTA: asset(add, 8),
      inputFtARaw: 500000n,
      minFtBOutRaw: 1n,
      receiverAddress: address,
    });
    const sold = check(sell, 88);
    assert.equal(sell.nextState.actualFtBAmount - sell.nextState.ftBAmount, sell.quote.fees.lpFeeRaw);
    const partial = await amm.removeLP({
      ...inputs(sold),
      userLP: asset(add, 6),
      burnAmountRaw: 2500000n,
      receiverAddress: address,
    });
    assert.equal(partial.quote.ftADecrementRaw, sell.nextState.actualFtAAmount / 4n);
    const less = check(partial, 94);
    const full = await amm.removeLP({
      ...inputs(less),
      userLP: asset(less, 12),
      burnAmountRaw: 7500000n,
      receiverAddress: address,
    });
    const empty = check(full, 94);
    assert.equal(
      full.nextState.actualFtAAmount + full.nextState.actualFtBAmount + full.nextState.ftLpAmount,
      0n
    );
    const refill = await amm.addLP({
      ...inputs(empty),
      userFTA: asset(less, 6),
      userFTB: asset(less, 8),
      incrementFtARaw: partial.quote.ftADecrementRaw,
      incrementFtBRaw: partial.quote.ftBDecrementRaw,
      lpLockTime: kind === 'timelocked' ? 0 : undefined,
      lpReceiverAddress: address,
    });
    const refilled = check(refill, 96);
    const again = await amm.addLP({
      ...inputs(refilled),
      userFTA: asset(empty, 6),
      userFTB: asset(empty, 8),
      incrementFtBRaw: 50000n,
      lpLockTime: kind === 'timelocked' ? 0 : undefined,
      lpReceiverAddress: address,
    });
    check(again, 96);
  });
}

test('FT/FT validates whitelist size, distinct hashes and public pool signing', async () => {
  const { config, amm, mint, first } = fixture();
  const configured = (hashes) => new TBCAMMFF({
    ...config, authorization: { kind: 'controller', controllerPubKeyHashes: hashes },
  });
  const hashes = members.map(pubKeyHash);
  assert.throws(() => configured([]), /1-5/);
  assert.throws(() => configured([...hashes, pubKeyHash(owner)]), /1-5/);
  assert.throws(() => configured([hashes[0], hashes[0].toUpperCase()]), /duplicate/);
  assert.throws(() => configured([members[0].publicKey.toString()]), /20 bytes/);
  assert.throws(() => configured(new Array(1)), /20 bytes/);
  const tx = await mint();
  assert.throws(() => configured(hashes).readPoolState(tx), /authorization/);
  assert.throws(() => amm.prepareAddLP({ ...first(tx), controllerSigner: signer }), /public Pool/);
});

test('one controller uses the exact compiler template and only the whitelist may authorize vin 0', async () => {
  const { amm, mint, first, config, a, b } = fixture({ controllers: [members[0]], tag: '' });
  const tx = await mint();
  const input = tx.inputs[0];
  const original = TBC20Standard.encodeOriginalUtxo({
    txId: input.prevTxId.toString('hex'), outputIndex: input.outputIndex,
  });
  const artifact = require('../../lib/util/tbc-amm-ff/artifacts/pool_ftft_hash_lock.json');
  const expected = artifact.lock.hex
    .replaceAll('<self.OriginalUTXO36>', '24' + original.toString('hex'))
    .replaceAll('<self.FtTapeSize1>', '013d')
    .replaceAll('<self.FeeController20>', '14' + pubKeyHash(fee))
    .replace('<self.Controller20>', '14' + pubKeyHash(members[0]))
    .replace('<self.ServiceProviderTag>', '00');
  assert.equal(tx.outputs[0].script.toHex(), expected);
  const opts = first(tx);
  assert.throws(() => amm.prepareAddLP({ ...opts, controllerSigner: undefined }), /Controller signer/);
  for (const other of [owner, fee, members[1]])
    assert.throws(() => amm.prepareAddLP({ ...opts, controllerSigner: privateKeySigner(other) }), /not a member/);
  for (const authorization of [{ kind: 'public' }, { kind: 'controller', controllerPubKeyHashes: [pubKeyHash(members[1])] }])
    assert.throws(() => new TBCAMMFF({ ...config, authorization }).readPoolState(tx), /authorization/);
  const badFlags = new tbc.Transaction(tx.toBuffer());
  const tape = decodePoolFFTape(tx.outputs[1].script);
  badFlags.outputs[1].setScript(tbc.Script.fromBuffer(encodePoolFFTape({
    ...tape, withSwapHashLock: false, withLpHashLock: false,
  })));
  assert.throws(() => TBCAMMFF.fromPool(badFlags, a, b), /flags/);

  // Supply a valid signature for the same transaction from the fee recipient.
  // Only the controller membership check should fail.
  const { transaction } = await amm.addLP(opts);
  const outsider = new tbc.Script().add(Buffer.from(transaction.getSignature(0, fee), 'hex'))
    .add(fee.publicKey.toBuffer());
  const input0 = transaction.inputs[0];
  input0.setScript(tbc.Script.fromChunks([...outsider.chunks, ...input0.script.chunks.slice(2)]));
  const report = validateTbcAmmTransaction(transaction);
  assert.deepEqual(report.inputs.map((i) => i.success), [false, true, true, true, true, true]);
  assert.equal(report.inputs[0].error, 'SCRIPT_ERR_EQUALVERIFY');
});

test('FT/FT recovery rejects altered whitelist order, extra entries and a missing signature check', async () => {
  const { mint, a, b } = fixture({ controllers: members, tag: Buffer.alloc(256, 0x61) });
  const tx = await mint();
  const code = tx.outputs[0].script.toHex();
  const [firstHash, secondHash] = members.map(pubKeyHash).sort();
  const start = code.indexOf('7614' + firstHash + '87637567');
  const end = code.lastIndexOf('ad516a');
  assert(start > 0 && end > start);
  const unsorted = code.slice(0, start) + code.slice(start)
    .replace(secondHash, firstHash).replace(firstHash, secondHash);
  for (const hex of [
    unsorted,
    code.replace(secondHash, firstHash),
    code.slice(0, start) + '7614' + '00'.repeat(20) + '87637567' + code.slice(start, end) + '68' + code.slice(end),
    code.slice(0, end) + '75' + code.slice(end + 2),
  ]) {
    assert.equal(detectPoolVersion(hex), null);
    const bad = new tbc.Transaction(tx.toBuffer());
    bad.outputs[0].setScript(tbc.Script.fromHex(hex));
    assert.throws(() => TBCAMMFF.fromPool(bad, a, b));
  }
});

for (const [supplyA, supplyB, roles] of [
  [A, B, []],
  [A + 1n, B, ['ft-a-change']],
  [A, B + 1n, ['ft-b-change']],
  [A + 1n, B + 1n, ['ft-a-change', 'ft-b-change']],
]) {
  test('optional change pair positions: ' + (roles.join(',') || 'neither'), async () => {
    const { amm, mint, first, check } = fixture({
      supplyA,
      supplyB,
      size: 127,
      tag: '',
      dust: 2000000n,
    });
    const result = await amm.addLP(first(await mint()));
    check(result, 96);
    assert.deepEqual(
      result.layout.assetOutputs.slice(3).map((o) => o.role),
      roles
    );
    assert.equal(result.changeVout, undefined);
  });
}

test('zero service fee keeps a Code/Tape pair, exact input needs no FT change', async () => {
  const { amm, mint, first, check, inputs, asset } = fixture({
    supplyB: B + 1000000n,
    rates: { ...feeRates, serviceProviderFeeRate: 0, protocolFeeRate: 0 },
  });
  const add = check(await amm.addLP(first(await mint())), 96);
  const swapped = await amm.swapFTA({
    ...inputs(add),
    userFTB: asset(add, 10),
    inputFtBRaw: 1000000n,
    minFtAOutRaw: 1n,
    receiverAddress: address,
  });
  const tx = check(swapped, 88);
  assert.equal(swapped.layout.assetOutputs.at(-1).role, 'ft-fee');
  assert.equal(TBC20Standard.parseTape(tx.outputs[9].script).balance, 0n);
  assert.equal(swapped.changeVout, 10);
  assert.equal(swapped.quote.fees.serviceFeeRaw, 0n);
});

test('LP transfer, merge and timelock release use the FT/FT Pool issuance proof', async () => {
  const { amm, mint, first, check, funding, asset, inputs } = fixture({ kind: 'timelocked', size: 66 });
  const add = check(await amm.addLP(first(await mint())), 96);
  const common = { receiverAddress: address };
  const transferred = check(
    await amm.transferLP({ ...common, funding: funding(), inputs: [asset(add, 6)], amountRaw: 3000000n })
  );
  const unlocked = check(
    await amm.unlockLP({
      ...common,
      funding: funding(),
      inputs: [asset(transferred, 0), asset(transferred, 2)],
    })
  );
  const parsed = TBC20LP.parseTape(unlocked.outputs[1].script, { timelocked: true });
  assert.equal(parsed.balance, 10000000n);
  assert.equal(parsed.lockTime, 0);
  const empty = await amm.removeLP({
    ...inputs(add),
    userLP: asset(unlocked, 0),
    burnAmountRaw: parsed.balance,
    receiverAddress: address,
  });
  check(empty, 94);
});

test('pool template, fee controller, reserves, Tape boundaries and LP binding are verified', async () => {
  const { amm, mint, a, b, config } = fixture({ tag: Buffer.alloc(256, 0x41) });
  assert.throws(() => new TBCAMMFF({ ...config, ftBGenesisTx: a }), /distinct/);
  assert.throws(() => new TBCAMMFF({ ...config, ftBGenesisTx: fixture({ size: 66 }).b }), /Tape size/);
  assert.throws(() => new TBCAMMFF({ ...config, authorization: { kind: 'controller' } }), /1-5/);
  const tx = await mint();
  assert.throws(() => TBCAMMFF.fromPool(tx, b, a), /order/);
  assert.throws(() => TBCAMMFF.fromPool(tx, a, b, address), /fee configuration/);
  const tape = tx.outputs[1].script.toBuffer();
  assert.equal(tape.length, 236);
  assert.equal(tape.subarray(0, 4).toString('hex'), '006a4cdd');
  assert.equal(tape.subarray(130, 162).toString('hex'), a.id);
  assert.equal(tape.subarray(162, 194).toString('hex'), b.id);
  assert.equal(tape.subarray(194, 202).toString('hex'), '6400000032009600');
  assert.deepEqual(tape.subarray(202, 222), fee.toAddress().hashBuffer);
  assert.deepEqual(tape.subarray(222, 225), Buffer.alloc(3));
  assert.deepEqual(tape.subarray(225), Buffer.concat([Buffer.from([10]), Buffer.from('POOLFFTAPE')]));
  const legacy = Buffer.concat([
    Buffer.from('006a4ca4', 'hex'),
    tape.subarray(4, 130),
    Buffer.alloc(38),
    tape.subarray(225),
  ]);
  assert.throws(() => decodePoolFFTape(legacy), /236-byte/);
  assert.deepEqual(encodePoolFFTape(decodePoolFFTape(tape)), tape);
  for (const i of [0, 3, 225, 226, 235]) {
    const bad = Buffer.from(tape);
    bad[i] ^= 1;
    assert.throws(() => decodePoolFFTape(bad), /236-byte/);
  }
  for (const i of [4, 38, 72, 113, 130, 161, 162, 193, 194, 196, 198, 200, 202, 221, 222, 223, 224]) {
    const bad = new tbc.Transaction(tx.uncheckedSerialize());
    const buf = Buffer.from(tape);
    buf[i] ^= 128;
    bad.outputs[1].setScript(tbc.Script.fromBuffer(buf));
    assert.throws(() => amm.readPoolState(bad));
  }
  const code = amm.readPoolState(tx).codeScript.toBuffer();
  code[0] ^= 1;
  const decoded = decodePoolFFTape(tx.outputs[1].script);
  decoded.ftAPartialHash.fill(0);
  assert.equal(amm.readPoolState(tx).poolValue, 1500n);
  assert.equal(detectPoolVersion(code), null);
  for (const i of [0, 1, 2, 3, 4, 5]) {
    const bad = new tbc.Transaction(tx.uncheckedSerialize());
    bad.outputs[i].satoshis += 1;
    assert.throws(() => amm.readPoolState(bad), /sat|500/);
  }
  const changed = new tbc.Transaction(tx.uncheckedSerialize());
  changed.outputs[4].setScript(changed.outputs[2].script);
  assert.throws(() => amm.readPoolState(changed), /identity/);
});

test('wrong inputs, stale snapshots and slippage fail during preparation', async () => {
  const { mint, first, amm, a, b, asset, inputs, check } = fixture();
  const tx = await mint();
  const opts = first(tx);
  assert.throws(() => amm.prepareAddLP({ ...opts, minLpOutRaw: 10000001n }), /minLpOutRaw/);
  assert.throws(() => amm.prepareAddLP({ ...opts, maxFtBInRaw: B - 1n }), /maxFtBInRaw/);
  assert.throws(() => amm.prepareAddLP({ ...opts, poolFTA: asset(a, 2) }), /reserve/);
  assert.throws(() => amm.prepareAddLP({ ...opts, poolFTB: asset(tx, 2) }), /reserve/);
  assert.throws(() => amm.prepareAddLP({ ...opts, userFTB: asset(a, 0) }), /identity/);
  assert.throws(() => amm.prepareAddLP({ ...opts, pool: { parentTx: tx, ancestorTx: b } }), /parent/);
  const firstAdd = check(await amm.addLP(opts), 96);
  const params = {
    ...inputs(firstAdd),
    userFTA: asset(firstAdd, 8),
    inputFtARaw: 1000000n,
    minFtBOutRaw: 1n,
    receiverAddress: address,
  };
  const q = amm.quoteSwapFTB(firstAdd, params.inputFtARaw);
  assert.throws(() => amm.prepareSwapFTB({ ...params, minFtBOutRaw: q.outputRaw + 1n }), /minimum/);
  assert.throws(() => amm.prepareSwapFTB({ ...params, minFtBOutRaw: undefined }), /bigint/);
  assert.throws(
    () => amm.prepareSwapFTB({ ...params, expectedSnapshotHash: amm.readPoolState(tx).snapshotHash }),
    /STALE/
  );
  assert.throws(() => amm.quoteSwapFTA(firstAdd, B), /strictly below/);
  assert.throws(() => amm.quoteSwapFTA(firstAdd, 5n), /retained/);
  assert.throws(
    () =>
      amm.prepareRemoveLP({
        ...params,
        userLP: asset(firstAdd, 6),
        burnAmountRaw: 10000000n,
        minFtAOutRaw: A + 1n,
      }),
    /minFtAOutRaw/
  );
});

test('arbitrary-precision quotes follow both reserve ledgers and round one combined fee', () => {
  const empty = {
    ftLpAmount: 0n,
    ftAAmount: 0n,
    ftBAmount: 0n,
    actualFtAAmount: 0n,
    actualFtBAmount: 0n,
  };
  const max = (1n << 63n) - 1n;
  const q = quoteFFAddLP(empty, { incrementFtARaw: max, incrementFtBRaw: max - 1n });
  assert.equal(q.ftLpIncrementRaw, max - 1n);
  assert.deepEqual(quoteFFRemoveLP(q.nextState, max - 1n).nextState, empty);
  assert.throws(() => quoteFFAddLP(q.nextState, { incrementFtBRaw: 10n }), /bigint/);
  const state = {
    ftLpAmount: 10000n,
    ftAAmount: 4762n,
    ftBAmount: 21000n,
    actualFtAAmount: 4764n,
    actualFtBAmount: 21000n,
  };
  const add = quoteFFAddLP(state, { incrementFtBRaw: 5250n });
  assert.equal(add.ftLpIncrementRaw, 2500n);
  assert.equal(add.ftAIncrementRaw, 1191n);
  assert.equal(add.ftAReserveIncrementRaw, 1191n);
  assert.equal(quoteFFRemoveLP(state, 2500n).ftAReserveDecrementRaw, 1190n);
  const small = quoteFFSwap(state, 'A_TO_B', 501n, { totalFeeBps: 35, lpFeeBps: 25 }, 0n);
  assert.equal(small.fees.serviceFeeRaw, 2n);
  assert.equal(small.fees.lpFeeRaw, 4n);
});

test('both FT IDs and fee settings survive swaps and subsequent LP issuance', async () => {
  const { mint, first, check, inputs, asset, amm, a, b } = fixture();
  const tx = await mint();
  const recovered = TBCAMMFF.fromPool(tx, a, b, feeAddress);
  const add = check(await recovered.addLP(first(tx)), 96);
  const buy = check(
    await amm.swapFTA({
      ...inputs(add),
      userFTB: asset(add, 10),
      inputFtBRaw: 1000000n,
      minFtAOutRaw: 1n,
      receiverAddress: address,
    }),
    88
  );
  const budget = { incrementFtARaw: 1000000n, incrementFtBRaw: 2100000n };
  const q = recovered.quoteAddLP(buy, budget);
  assert.equal(q.ftLpIncrementRaw, 1000000n);
  assert.equal(q.ftAIncrementRaw, 476429n);
  assert.equal(q.ftAReserveIncrementRaw, 476191n);
  const r = await recovered.addLP({
    ...inputs(buy),
    userFTA: asset(add, 8),
    userFTB: asset(buy, 10),
    ...budget,
    lpReceiverAddress: address,
    expectedSnapshotHash: q.snapshotHash,
  });
  check(r, 96);
  assert.deepEqual(r.nextState.tape.suffixData, tx.outputs[1].script.toBuffer().subarray(130, 225));
  assert.deepEqual(r.quote, q);
});

test('fee below ten FT units still pays the exact recipient and one LP fee rounds down', async () => {
  const { mint, first, check, inputs, asset, amm } = fixture({
    rates: { ...feeRates, lpFeeRate: 25, serviceProviderFeeRate: 0, protocolFeeRate: 10 },
  });
  const add = check(await amm.addLP(first(await mint())), 96);
  const sale = await amm.swapFTB({
    ...inputs(add),
    userFTA: asset(add, 8),
    inputFtARaw: 501n,
    minFtBOutRaw: 1n,
    receiverAddress: address,
  });
  check(sale, 88);
  assert.equal(sale.quote.fees.serviceFeeRaw, 2n);
  assert.equal(TBC20Standard.parseTape(sale.transaction.outputs[9].script).balance, 2n);
  assert.deepEqual(
    sale.transaction.outputs[8].script.chunks.at(-2).buf,
    TBC20Standard.addressController(feeAddress)
  );
});

test('the common fee and flags bytes match TBCAMM including uint16LE rates', async () => {
  const { encodePoolTape } = require('../../lib/util/tbc-amm/tape');
  const { mint, a, b } = fixture({
    kind: 'timelocked',
    size: 66,
    rates: { lpFeeRate: 257, taxFeeRate: 513, serviceProviderFeeRate: 769, protocolFeeRate: 1025 },
  });
  const tx = await mint();
  const bytes = tx.outputs[1].script.toBuffer();
  const tape = decodePoolFFTape(bytes);
  const single = encodePoolTape({ ...tape, tbcAmount: 0n });
  assert.deepEqual(bytes.subarray(194, 225), single.subarray(128, 159));
  assert.equal(bytes.subarray(194, 202).toString('hex'), '0101010201030104');
  assert.equal(bytes.subarray(222, 225).toString('hex'), '000100');
  for (const overrides of [
    { ftAContractId: b.id },
    { ftBContractId: a.id },
    { feeAddress: owner.toAddress().hashBuffer },
    { withLpLocktime: false },
    { withSwapHashLock: true, withLpHashLock: true },
  ]) {
    const bad = new tbc.Transaction(tx.toBuffer());
    bad.outputs[1].setScript(tbc.Script.fromBuffer(encodePoolFFTape({ ...tape, ...overrides })));
    assert.throws(() => TBCAMMFF.fromPool(bad, a, b), /identity|flags|fee configuration/);
  }
  for (const overrides of [
    { ftAContractId: '00' },
    { ftBContractId: 'z'.repeat(64) },
    { feeAddress: Buffer.alloc(21) },
    { withSwapHashLock: true },
    { withLpHashLock: true },
    { withLpLocktime: 2 },
  ])
    assert.throws(() => encodePoolFFTape({ ...tape, ...overrides }));
});

test('the signed Pool input enforces the entire suffix, FeeController and marker push', async () => {
  const { buildFFUnlockScript } = require('../../lib/util/tbc-amm-ff/witness');
  const {
    buildTbc20StandardUnlockScript,
  } = require('../../lib/util/tbc20-standard/tbc20-standard-unlock');
  const { amm, mint, first, a, b, chain } = fixture();
  const genesis = await mint();
  const opts = first(genesis);
  const prepared = amm.prepareAddLP(opts);
  const assets = prepared.layout.assetOutputs;
  function signFunding(tx, vin) {
    const sig = Buffer.from(tx.getSignature(vin, funder), 'hex');
    tx.inputs[vin].setScript(new tbc.Script().add(sig).add(funder.publicKey.toBuffer()));
  }
  function alterTape(tx, offset) {
    const bytes = Buffer.from(tx.outputs[1].script.toBuffer());
    bytes[offset] ^= 1;
    tx.outputs[1].setScript(tbc.Script.fromBuffer(bytes));
  }
  // Changing both copies keeps the suffix comparison true. Code must still bind the recipient.
  for (const [offset, both] of [
    [130, false],
    [162, false],
    [194, false],
    [202, false],
    [223, false],
    [224, false],
    [202, true],
    [221, true],
    [225, true],
  ]) {
    const preTx = new tbc.Transaction(genesis.toBuffer());
    if (both) {
      preTx.inputs[0].output = genesis.inputs[0].output;
      alterTape(preTx, offset);
      signFunding(preTx, 0);
      assert(validateTbcAmmTransaction(preTx).success);
    }
    const tx = prepared.transaction;
    alterTape(tx, offset);
    for (const vin of [0, 3, 4]) tx.inputs[vin].prevTxId = Buffer.from(preTx.id, 'hex');
    const inputTxs = [a, b, preTx, preTx, opts.funding.parentTx];
    tx.inputs[0].setScript(
      buildFFUnlockScript(
        {
          tx,
          preTx,
          prePreTx: opts.pool.ancestorTx,
          inputTxs,
          option: 1,
        },
        assets
      )
    );
    const outputGroups = [
      { codeVout: 0, tapeVout: 1 },
      ...assets.map(({ codeVout, tapeVout }) => ({ codeVout, tapeVout })),
      { codeVout: prepared.changeVout },
    ];
    for (const vin of [1, 2, 3, 4]) {
      tx.inputs[vin].setScript(
        buildTbc20StandardUnlockScript({
          currentTx: tx,
          inputIndex: vin,
          preTx: inputTxs[vin - 1],
          preTxVout: tx.inputs[vin].outputIndex,
          outputGroups,
          ancestorTransactions: chain,
          privateKey: owner,
          contractController: vin >= 3 ? { transaction: preTx, currentInputIndex: 0 } : undefined,
        })
      );
    }
    signFunding(tx, 5);
    const report = validateTbcAmmTransaction(tx);
    assert.deepEqual(
      report.inputs.map((i) => i.success),
      [false, true, true, true, true, true],
      'offset ' + offset
    );
    assert.equal(report.inputs[0].error, 'SCRIPT_ERR_EQUALVERIFY');
  }
});
