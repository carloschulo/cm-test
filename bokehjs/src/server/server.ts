import crypto from "node:crypto"
import type {IncomingMessage} from "http"
import {WebSocketServer} from "ws"
import yargs from "yargs"

import pkg_json from "./package.json" with {type: "json"}
import {Receiver} from "../lib/protocol/receiver.js"
import {Message} from "../lib/protocol/message.js"
import {isString} from "../lib/core/util/types.js"
// import {Document} from "document/document"

class Document {}

type Token = {
  session_expiry: number
  session_id: string
  [key: string]: unknown
}

type ParsedToken = {
  payload: Token
  base_token: string
  signature?: string
}

function parse_token(token: string): Token {
  let payload = token.split(".")[0]
  const mod = payload.length % 4
  if (mod != 0) {
    payload += "=".repeat(4-mod)
  }
  payload = payload.replace(/_/g, "/").replace(/-/g, "+")
  const json = Buffer.from(payload, "base64").toString()
  return JSON.parse(json)
}

function extract_token(token: string): ParsedToken | null {
  const dot_index = token.indexOf(".")
  const base_token = dot_index !== -1 ? token.slice(0, dot_index) : token
  const signature = dot_index !== -1 ? token.slice(dot_index + 1) : undefined
  try {
    const payload = parse_token(token)
    if (typeof payload !== "object" || payload === null) {
      return null
    }
    if (typeof payload.session_id !== "string" || typeof payload.session_expiry !== "number") {
      return null
    }
    return {payload, base_token, signature}
  } catch {
    return null
  }
}

function verify_signature(base_id: string, signature: string, secret_key: string): boolean {
  try {
    const expected = crypto.createHmac("sha256", secret_key).update(base_id, "utf-8").digest("base64url")
    const a = Buffer.from(signature)
    const b = Buffer.from(expected)
    if (a.byteLength !== b.byteLength) {
      return false
    }
    return crypto.timingSafeEqual(a, b)
  } catch {
    return false
  }
}

function check_session_id_signature(session_id: string, secret_key: string): boolean {
  const dot_index = session_id.indexOf(".")
  if (dot_index === -1) {
    return false
  }
  const base_id = session_id.slice(0, dot_index)
  const id_sig = session_id.slice(dot_index + 1)
  return verify_signature(base_id, id_sig, secret_key)
}

function signatures_match(sig1: string | undefined, sig2: string | undefined): boolean {
  if (sig1 === undefined && sig2 === undefined) {
    return true
  }
  if (sig1 === undefined || sig2 === undefined) {
    return false
  }
  const a = Buffer.from(sig1)
  const b = Buffer.from(sig2)
  if (a.byteLength !== b.byteLength) {
    return false
  }
  return crypto.timingSafeEqual(a, b)
}

type ID = string

type ModelRep = {
  id: string
  type: string
  attributes: {[key: string]: unknown}
}

type DocJson = {
  version?: string
  title?: string
  //defs?: ModelDef[]
  roots: ModelRep[]
}

type PullDoc = {
  doc: DocJson
}

const TOKEN = Symbol("TOKEN")
type Request = IncomingMessage & {[TOKEN]?: string}

const argv = yargs(process.argv.slice(2)).options({
  host: {type: "string", default: "127.0.0.1"},
  port: {type: "number", default: 5877},
  "secret-key": {type: "string", default: process.env.BOKEH_SECRET_KEY},
  "sign-sessions": {type: "boolean", default: process.env.BOKEH_SIGN_SESSIONS != null ? ["true", "yes", "1"].includes(process.env.BOKEH_SIGN_SESSIONS) : undefined},
}).parseSync()

const {host, port} = argv
const secret_key = argv["secret-key"]
const sign_sessions = argv["sign-sessions"] ?? (secret_key != null)

if (sign_sessions && !secret_key) {
  console.error("To sign sessions, the BOKEH_SECRET_KEY environment variable or --secret-key option must be set.")
  process.exit(1)
}

function log(_message: string): void {
  //console.log(message)
}

const wss = new WebSocketServer({
  host,
  port,
  handleProtocols: (protocols, request: Request) => {
    if (protocols.size == 2) {
      const [bokeh, token] = protocols
      if (bokeh == "bokeh") {
        request[TOKEN] = token
        return "bokeh"
      }
    }

    return false
  },
})

class ServerSession {
  constructor(readonly id: ID, readonly token_signature?: string, readonly document: Document = new Document()) {}
}

const sessions: Map<ID, ServerSession> = new Map()

wss.on("connection", (ws, req: Request) => {
  ws.binaryType = "arraybuffer"

  const token = req[TOKEN]
  if (ws.protocol != "bokeh" || token == null) {
    ws.close()
    return
  }

  const extracted = extract_token(token)
  if (extracted == null) {
    ws.close()
    return
  }

  const {payload, base_token, signature} = extracted
  const {session_id, session_expiry} = payload

  if (Date.now() > session_expiry) {
    ws.close()
    return
  }

  if (sign_sessions) {
    if (signature == null || !verify_signature(base_token, signature, secret_key!)) {
      log(`Token for session ${session_id} had invalid signature`)
      ws.close()
      return
    }
    if (session_id.includes(".") && !check_session_id_signature(session_id, secret_key!)) {
      log(`Session id ${session_id} had invalid signature`)
      ws.close()
      return
    }
  }

  const session = (() => {
    const session = sessions.get(session_id)
    if (session != null) {
      if (!signatures_match(session.token_signature, signature)) {
        log(`Rejected connection to session ${session_id}: signature mismatch`)
        ws.close()
        return null
      }
      return session
    } else {
      const session = new ServerSession(session_id, signature)
      sessions.set(session_id, session)
      return session
    }
  })()

  if (session == null) {
    return
  }

  const receiver = new Receiver()
  log(`Connected to session ${session.id}`)

  const ack = Message.create("ACK", {})
  ack.send(ws)

  ws.addEventListener("message", (event) => {
    const {data, type} = event
    log(`received: ${data} ${type}`)
    if (isString(data) || data instanceof ArrayBuffer) {
      receiver.consume(data)
    } else {
      ws.close()
      return
    }

    const msg = receiver.message
    if (msg != null) {
      const reply = (() => {
        switch (msg.msgtype()) {
          case "PULL-DOC-REQ":
            return Message.create<PullDoc>("PULL-DOC-REPLY", {
              doc: {
                version: pkg_json.version,
                title: "NodeJS application",
                roots: [],
              },
            })
          case "PUSH-DOC":
          case "PATCH-DOC":
          case "SYNC":
            return Message.create("OK", {})
          default:
            return null
        }
      })()

      if (reply != null) {
        reply.header.reqid = msg.msgid()
        reply.send(ws)
      }
    }
  })

  ws.addEventListener("error", (event) => {
    const {message} = event
    log(`Client errored: ${message}`)
  })

  ws.addEventListener("close", (event) => {
    const {code, reason} = event
    log(`Client disconnected (${code}): ${reason}`)
  })
})

const address = `ws://${host}:${port}`

console.log(`BokehJS server ${pkg_json.version} listening on ${address}`)
process.send?.("ready")
