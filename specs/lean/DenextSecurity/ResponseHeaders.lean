/-
  Formal specification of Denext's response-header sanitization invariants:
  1. Egress internal-header stripping: no `x-middleware-*` header ever leaks on egress
     (GHSA-f82v-jwr5-mffw / middleware header isolation).
  2. Re-wrapped `fetch()` response framing-header stripping: `transfer-encoding` is always
     removed, and `content-encoding` + `content-length` are removed whenever the upstream
     response was transparently decompressed (`gzip`, `br`, or `deflate` when runtime supports it)
     (GHSA-pc58-hwjq-p385).
-/

namespace DenextSecurity.ResponseHeaders

structure Header where
  name : String
  value : String
  deriving DecidableEq, Repr

def isMiddlewareHeaderName (name : String) : Bool :=
  name.toLower.startsWith "x-middleware-"

def stripMiddlewareHeaders (headers : List Header) : List Header :=
  headers.filter (fun h => !isMiddlewareHeaderName h.name)

def isTransparentEncoding (enc : String) (decodesDeflate : Bool) : Bool :=
  let low := enc.trim.toLower
  low == "gzip" || low == "br" || (decodesDeflate && low == "deflate")

def findHeaderValue (headers : List Header) (targetLower : String) : Option String :=
  match headers.find? (fun h => h.name.toLower == targetLower) with
  | some h => some h.value
  | none => none

def cloneForwardHeadersSpec
    (headers : List Header)
    (fromFetch : Bool)
    (decodesDeflate : Bool) : List Header :=
  if !fromFetch then
    headers
  else
    let dropEncoding :=
      match findHeaderValue headers "content-encoding" with
      | some enc => isTransparentEncoding enc decodesDeflate
      | none => false
    headers.filter (fun h =>
      let k := h.name.toLower
      if k == "transfer-encoding" then false
      else if dropEncoding && (k == "content-encoding" || k == "content-length") then false
      else true)

theorem egress_strips_all_middleware_headers (headers : List Header) (h : Header) :
    h ∈ stripMiddlewareHeaders headers → isMiddlewareHeaderName h.name = false := by
  intro hmem
  simp [stripMiddlewareHeaders, List.mem_filter] at hmem
  exact hmem.2

theorem strip_middleware_idempotent (headers : List Header) :
    stripMiddlewareHeaders (stripMiddlewareHeaders headers) = stripMiddlewareHeaders headers := by
  induction headers with
  | nil => rfl
  | cons hd tl ih =>
    simp [stripMiddlewareHeaders] at *
    cases h : isMiddlewareHeaderName hd.name <;> simp [h, ih]

theorem fetch_rewrap_strips_transfer_encoding
    (headers : List Header) (decodesDeflate : Bool) (h : Header) :
    h ∈ cloneForwardHeadersSpec headers true decodesDeflate →
    h.name.toLower ≠ "transfer-encoding" := by
  intro hmem hEq
  simp [cloneForwardHeadersSpec, List.mem_filter, hEq] at hmem

theorem non_fetch_preserves_headers (headers : List Header) (decodesDeflate : Bool) :
    cloneForwardHeadersSpec headers false decodesDeflate = headers := by
  rfl

-- @denext.export name="cloneForwardHeadersSpec" input=json output=json inputType="{ headers: Array<{ name: string; value: string }>; fromFetch: boolean; decodesDeflate: boolean }" outputType="Array<{ name: string; value: string }>" description="Formally verified response-header sanitization spec"
@[export denext_clone_forward_headers_spec]
def exportCloneForwardHeaders (headers : List Header) (fromFetch decodesDeflate : Bool) : List Header :=
  cloneForwardHeadersSpec headers fromFetch decodesDeflate

end DenextSecurity.ResponseHeaders
