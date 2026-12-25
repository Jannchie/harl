// 发布包的签名。`harl update` 用编进二进制的公钥（crates/harl/release-keys.txt）核对，见 crates/harl/src/update.rs。
//
//   node scripts/sign.mjs keygen [私钥文件]     生成一对密钥：公钥写进仓库，私钥写到文件并设成仓库的 Actions secret
//   node scripts/sign.mjs sign <版本> <目录>    release.yml 用：给目录里每个包写一个 <包名>.sig，私钥取自 HARL_SIGNING_KEY
//
// 私钥要另外留一份：GitHub 的 secret 读不回来，丢了的话已装的 harl 不再接受新版本，只能手动重装。
// 换密钥：再 keygen 一次（公钥会多一行），用旧私钥发一版带着新公钥的，之后换成新私钥，再删掉旧的那行。
import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const KEYS = fileURLToPath(new URL('../crates/harl/release-keys.txt', import.meta.url))
const hexOf = (key) => Buffer.from(key.export({ format: 'jwk' }).x, 'base64url').toString('hex')
/** 和 update.rs 的 `signed_text` 一致：带上版本和包名，旧版本的包、别的平台的包不能拿来冒充 */
const signedText = (version, name, archive) => `harl ${version} ${name} ${createHash('sha256').update(archive).digest('hex')}\n`

function keygen(file = path.join(homedir(), 'harl-signing-key.pem')) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' })
  // wx：已经有一把时不覆盖
  writeFileSync(file, pem, { mode: 0o600, flag: 'wx' })
  execFileSync('gh', ['secret', 'set', 'HARL_SIGNING_KEY'], { input: pem, stdio: ['pipe', 'inherit', 'inherit'] })
  appendFileSync(KEYS, `${hexOf(publicKey)}\n`)
  console.log(`私钥在 ${file}，请另存一份到密码管理器。公钥已写进 ${path.relative(process.cwd(), KEYS)}，提交后下一次发布起生效。`)
}

function signAll(version, dir) {
  const keys = readFileSync(KEYS, 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#'))
  if (!keys.length) {
    console.log('::warning::release-keys.txt 里没有公钥，这一版不签名')
    return
  }
  if (!process.env.HARL_SIGNING_KEY) throw new Error('有公钥却没有 HARL_SIGNING_KEY：这样发出去的版本谁都装不上')
  const key = createPrivateKey(process.env.HARL_SIGNING_KEY)
  const publicKey = createPublicKey(key)
  if (!keys.includes(hexOf(publicKey))) throw new Error('HARL_SIGNING_KEY 和 release-keys.txt 里的公钥对不上')
  const names = readdirSync(dir).filter((n) => /^harl-.*\.(zip|tar\.gz)$/.test(n))
  if (!names.length) throw new Error(`${dir} 里没有发布包`)
  for (const name of names) {
    const text = Buffer.from(signedText(version, name, readFileSync(path.join(dir, name))))
    const sig = sign(null, text, key)
    if (!verify(null, text, publicKey, sig)) throw new Error(`${name} 的签名核对不过`)
    writeFileSync(path.join(dir, `${name}.sig`), `${sig.toString('hex')}\n`)
    console.log(`已签名 ${name}`)
  }
}

const [cmd, ...args] = process.argv.slice(2)
if (cmd === 'keygen') keygen(...args)
else if (cmd === 'sign' && args.length === 2 && existsSync(args[1])) signAll(...args)
else {
  console.error('用法：node scripts/sign.mjs keygen [私钥文件] | sign <版本> <目录>')
  process.exit(2)
}
