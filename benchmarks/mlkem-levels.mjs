/* eslint-disable no-console */
/**
 * ML-KEM-768 against ML-KEM-1024 in the XXhfs handshake: what the higher
 * parameter set costs in time and in bytes.
 *
 * Same method as paired-passes.mjs: every configuration is measured inside
 * each iteration, in rotating order, so machine drift is common-mode and
 * cancels in the per-iteration ratio.
 *
 * The ML-KEM-1024 handshake here is the ML-KEM-768 one with a different
 * `kemBackend`. It keeps the 768 Noise protocol name, so it is NOT a
 * specified suite and must not go on a real wire: a real 1024 suite would
 * have its own name and protocol ID. The name only changes the initial
 * handshake hash, not the work done, so the timing carries over.
 *
 *   node benchmarks/mlkem-levels.mjs [passes] [iterations]
 */

import { generateKeyPair } from '@libp2p/crypto/keys'
import { peerIdFromPrivateKey } from '@libp2p/peer-id'
import { defaultLogger } from '@libp2p/logger'
import { multiaddrConnectionPair } from '@libp2p/utils'
import { ml_kem768, ml_kem1024 } from '@noble/post-quantum/ml-kem.js'
import { stubInterface } from 'sinon-ts'
import { noise } from '../dist/src/index.js'
import { noiseHFS } from '../dist/src/noise-hfs.js'
import { defaultCrypto } from '../dist/src/crypto/index.js'

const PASSES = Number(process.argv[2] ?? 5)
const ITERS = Number(process.argv[3] ?? 30)
const WARMUP = 5
const KEM_ITERS = 100
const KEM_WARMUP = 10

function kemBackend (impl) {
  // Lengths are read off real outputs, not typed in from FIPS 203.
  const probeKeys = impl.keygen()
  const probe = impl.encapsulate(probeKeys.publicKey)
  return {
    PUBKEY_LEN: probeKeys.publicKey.length,
    SK_LEN: probeKeys.secretKey.length,
    CT_LEN: probe.cipherText.length,
    SS_LEN: probe.sharedSecret.length,
    generateKemKeyPair: () => impl.keygen(),
    encapsulate: (publicKey) => impl.encapsulate(publicKey),
    decapsulate: (cipherText, secretKey) => impl.decapsulate(cipherText, secretKey)
  }
}

const KEMS = { mlkem768: kemBackend(ml_kem768), mlkem1024: kemBackend(ml_kem1024) }

const CONFIGS = {
  xx: () => noise(),
  hfs768: () => noiseHFS({ crypto: defaultCrypto, kemBackend: KEMS.mlkem768 }),
  hfs1024: () => noiseHFS({ crypto: defaultCrypto, kemBackend: KEMS.mlkem1024 })
}

function makeComponents (privateKey, peerId) {
  return {
    privateKey,
    peerId,
    logger: defaultLogger(),
    upgrader: stubInterface({ getStreamMuxers: () => new Map() }),
    metrics: undefined
  }
}

async function timeOne (factory, keys) {
  const [outbound, inbound] = multiaddrConnectionPair()
  const init = factory()(makeComponents(keys.iPriv, keys.iPeer))
  const resp = factory()(makeComponents(keys.rPriv, keys.rPeer))
  const t0 = performance.now()
  await Promise.all([init.secureOutbound(outbound), resp.secureInbound(inbound)])
  return performance.now() - t0
}

function median (xs) {
  const v = [...xs].sort((a, b) => a - b)
  const m = v.length >> 1
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}

const range = (xs) => {
  const v = [...xs].sort((a, b) => a - b)
  return [v[0], v[v.length - 1]]
}

async function handshakePass (keys) {
  const names = Object.keys(CONFIGS)
  const samples = Object.fromEntries(names.map(n => [n, []]))
  for (let i = 0; i < ITERS; i++) {
    const order = names.slice(i % names.length).concat(names.slice(0, i % names.length))
    for (const name of order) {
      samples[name].push(await timeOne(CONFIGS[name], keys))
    }
  }
  const medians = Object.fromEntries(names.map(n => [n, median(samples[n])]))
  const paired = (a, b) => median(samples[a].map((v, i) => v / samples[b][i]))
  return {
    medians,
    medianOfRatios: {
      hfs768OverXx: paired('hfs768', 'xx'),
      hfs1024OverXx: paired('hfs1024', 'xx'),
      hfs1024OverHfs768: paired('hfs1024', 'hfs768')
    },
    kemCost768: medians.hfs768 - medians.xx,
    kemCost1024: medians.hfs1024 - medians.xx
  }
}

function kemPass () {
  // keygen, encapsulate, decapsulate and the full round trip, the two
  // parameter sets alternating and swapping which goes first.
  const names = Object.keys(KEMS)
  const ops = ['keygen', 'encapsulate', 'decapsulate', 'roundTrip']
  const samples = Object.fromEntries(names.map(n => [n, Object.fromEntries(ops.map(o => [o, []]))]))
  for (let i = -KEM_WARMUP; i < KEM_ITERS; i++) {
    const order = i % 2 === 0 ? names : [...names].reverse()
    for (const name of order) {
      const kem = KEMS[name]
      const t0 = performance.now()
      const keyPair = kem.generateKemKeyPair()
      const t1 = performance.now()
      const enc = kem.encapsulate(keyPair.publicKey)
      const t2 = performance.now()
      const secret = kem.decapsulate(enc.cipherText, keyPair.secretKey)
      const t3 = performance.now()
      if (secret.length !== enc.sharedSecret.length || secret.some((b, j) => b !== enc.sharedSecret[j])) {
        throw new Error(`${name}: decapsulation did not recover the shared secret`)
      }
      if (i >= 0) {
        samples[name].keygen.push(t1 - t0)
        samples[name].encapsulate.push(t2 - t1)
        samples[name].decapsulate.push(t3 - t2)
        samples[name].roundTrip.push(t3 - t0)
      }
    }
  }
  return Object.fromEntries(names.map(n => [n, Object.fromEntries(ops.map(o => [o, median(samples[n][o])]))]))
}

function wireSizes (kem) {
  // Empty handshake payload. Message A: e, e1. Message B: e, ekem1 (+tag),
  // s (+tag), payload tag. Message C: s (+tag), payload tag.
  const a = 32 + kem.PUBKEY_LEN
  const b = 32 + (kem.CT_LEN + 16) + (32 + 16) + 16
  const c = (32 + 16) + 16
  return { messageA: a, messageB: b, messageC: c, total: a + b + c }
}

async function main () {
  const iPriv = await generateKeyPair('Ed25519')
  const rPriv = await generateKeyPair('Ed25519')
  const keys = { iPriv, rPriv, iPeer: peerIdFromPrivateKey(iPriv), rPeer: peerIdFromPrivateKey(rPriv) }

  process.stderr.write(`warming up (${WARMUP})...\n`)
  for (let i = 0; i < WARMUP; i++) {
    for (const name of Object.keys(CONFIGS)) {
      await timeOne(CONFIGS[name], keys)
    }
  }

  const handshakes = []
  const kems = []
  for (let p = 1; p <= PASSES; p++) {
    process.stderr.write(`pass ${p}/${PASSES} (${ITERS} handshake iterations x 3, ${KEM_ITERS} KEM iterations x 2)...\n`)
    handshakes.push(await handshakePass(keys))
    kems.push(kemPass())
  }

  const across = (xs, get) => ({ median: median(xs.map(get)), range: range(xs.map(get)) })
  const report = {
    node: process.version,
    date: new Date().toISOString(),
    passes: PASSES,
    handshakeIterations: ITERS,
    kemIterations: KEM_ITERS,
    lengths: Object.fromEntries(Object.entries(KEMS).map(([n, k]) => [n, {
      publicKey: k.PUBKEY_LEN, secretKey: k.SK_LEN, cipherText: k.CT_LEN, sharedSecret: k.SS_LEN
    }])),
    wireSizesEmptyPayload: {
      xx: { messageA: 32, messageB: 96, messageC: 64, total: 192 },
      hfs768: wireSizes(KEMS.mlkem768),
      hfs1024: wireSizes(KEMS.mlkem1024)
    },
    handshakeMs: Object.fromEntries(Object.keys(CONFIGS).map(n => [n, across(handshakes, p => p.medians[n])])),
    medianOfRatios: Object.fromEntries(
      ['hfs768OverXx', 'hfs1024OverXx', 'hfs1024OverHfs768'].map(k => [k, across(handshakes, p => p.medianOfRatios[k])])
    ),
    kemCostMs: {
      mlkem768: across(handshakes, p => p.kemCost768),
      mlkem1024: across(handshakes, p => p.kemCost1024)
    },
    kemMicroMs: Object.fromEntries(Object.keys(KEMS).map(n => [n, Object.fromEntries(
      ['keygen', 'encapsulate', 'decapsulate', 'roundTrip'].map(o => [o, across(kems, p => p[n][o])])
    )])),
    perPass: { handshakes, kems }
  }
  console.log(JSON.stringify(report, null, 2))
}

main().catch(err => { console.error(err); process.exit(1) })
