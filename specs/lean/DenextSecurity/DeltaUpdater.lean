/-
  Formal specification of Denext's signed binary block-diff delta updater (`DNXD` v1,
  `src/desktop/updater-delta.ts` and atomic apply/rollback lifecycle in `src/desktop/updater.ts`):
  1. Binary header validation (`parseDeltaHeaderSpec` & `validateDeltaHeaderSpec`):
     - Requires exact 4-byte ASCII magic `"DNXD"` (`0x44, 0x4e, 0x58, 0x44`), minimum length
       `HEADER_SIZE + 1 = 85`, format version `1`, reserved flags `0`, block size in
       `[16, 1048576]`, and target byte length bounded by `MAX_SAFE_INT` and `maxTargetBytes`.
  2. Operation stream bounds enforcement (`execCopyStep`, `execInsertStep`, `executeDeltaStreamSpec`):
     - Every `OP_COPY` checks `len > 0`, `srcOffset + len ≤ base.length`, and
       `outPos + len ≤ targetSize` (no out-of-bounds read or write).
     - Every `OP_INSERT` checks `len > 0`, `dataStart + len ≤ delta.length`, and
       `outPos + len ≤ targetSize` (no out-of-bounds read or write).
     - Enforces canonical varint decoding, operation count cap (`maxOperations`), exact `OP_END`
       termination with no trailing bytes, and reconstructed length `out.length = targetSize`.
  3. Atomic apply / rollback state machine (`applyDeltaAtomicSpec`, `rollbackState`):
     - An invalid signature, base-hash mismatch, target-hash mismatch, or any format/bounds error
       NEVER transitions to `applied` and ALWAYS rolls back to `base`, preserving `baseImage`.
     - Rollback is idempotent (`rollbackState (rollbackState st) = rollbackState st`) and preserves
       the state-machine safety invariant.
-/

namespace DenextSecurity.DeltaUpdater

def DELTA_MAGIC : List UInt8 := [0x44, 0x4e, 0x58, 0x44]
def DELTA_FORMAT_VERSION : Nat := 1
def HEADER_SIZE : Nat := 84
def MIN_BLOCK_SIZE : Nat := 16
def MAX_BLOCK_SIZE : Nat := 1048576
def DEFAULT_MAX_TARGET_BYTES : Nat := 536870912
def DEFAULT_MAX_OPERATIONS : Nat := 10000000
def MAX_SAFE_INT : Nat := 9007199254740991

def OP_END : UInt8 := 0x00
def OP_COPY : UInt8 := 0x01
def OP_INSERT : UInt8 := 0x02

inductive DeltaError where
  | invalidFormat
  | unsupportedVersion
  | sizeExceeded
  | boundsExceeded
  | baseMismatch
  | targetMismatch
  | signature
  | integrity
  deriving DecidableEq, Repr

structure ParsedDeltaHeader where
  version : Nat
  flags : Nat
  blockSize : Nat
  targetSize : Nat
  baseHash : List UInt8
  targetHash : List UInt8
  deriving DecidableEq, Repr

structure ApplyConfig where
  maxTargetBytes : Nat
  maxOperations : Nat
  expectedBaseHash : Option (List UInt8)
  expectedTargetHash : Option (List UInt8)
  deriving DecidableEq, Repr

inductive UpdatePhase where
  | base
  | staged
  | applied
  deriving DecidableEq, Repr

structure UpdaterState where
  phase : UpdatePhase
  baseImage : List UInt8
  activeImage : List UInt8
  stagedImage : Option (List UInt8)
  baseHash : List UInt8
  activeHash : List UInt8
  deriving DecidableEq, Repr

def getU16BE (b0 b1 : UInt8) : Nat :=
  b0.toNat * 256 + b1.toNat

def getU32BE (b0 b1 b2 b3 : UInt8) : Nat :=
  b0.toNat * 16777216 + b1.toNat * 65536 + b2.toNat * 256 + b3.toNat

def getU64BE (b0 b1 b2 b3 b4 b5 b6 b7 : UInt8) : Nat :=
  getU32BE b0 b1 b2 b3 * 4294967296 + getU32BE b4 b5 b6 b7

def sliceBytes (xs : List UInt8) (offset len : Nat) : List UInt8 :=
  (xs.drop offset).take len

theorem sliceBytes_length (xs : List UInt8) (offset len : Nat)
    (h : offset + len ≤ xs.length) :
    (sliceBytes xs offset len).length = len := by
  unfold sliceBytes
  rw [List.length_take, List.length_drop]
  omega

def parseDeltaHeaderSpec (delta : List UInt8) : Except DeltaError ParsedDeltaHeader :=
  if delta.length < HEADER_SIZE + 1 then
    .error .invalidFormat
  else
    match delta with
    | m0 :: m1 :: m2 :: m3 ::
      v0 :: v1 :: fl0 :: fl1 ::
      bs0 :: bs1 :: bs2 :: bs3 ::
      ts0 :: ts1 :: ts2 :: ts3 :: ts4 :: ts5 :: ts6 :: ts7 :: after20 =>
      if m0 != 0x44 || m1 != 0x4e || m2 != 0x58 || m3 != 0x44 then
        .error .invalidFormat
      else
        let targetSize := getU64BE ts0 ts1 ts2 ts3 ts4 ts5 ts6 ts7
        if targetSize > MAX_SAFE_INT then
          .error .sizeExceeded
        else
          .ok {
            version := getU16BE v0 v1
            flags := getU16BE fl0 fl1
            blockSize := getU32BE bs0 bs1 bs2 bs3
            targetSize := targetSize
            baseHash := after20.take 32
            targetHash := (after20.drop 32).take 32
          }
    | _ => .error .invalidFormat

def validateDeltaHeaderSpec (hdr : ParsedDeltaHeader) (cfg : ApplyConfig) :
    Except DeltaError Unit :=
  if hdr.version != DELTA_FORMAT_VERSION then
    .error .unsupportedVersion
  else if hdr.flags != 0 then
    .error .invalidFormat
  else if hdr.blockSize < MIN_BLOCK_SIZE || hdr.blockSize > MAX_BLOCK_SIZE then
    .error .invalidFormat
  else if hdr.targetSize > cfg.maxTargetBytes then
    .error .sizeExceeded
  else
    match cfg.expectedBaseHash with
    | some expBase =>
      if hdr.baseHash != expBase then
        .error .baseMismatch
      else
        match cfg.expectedTargetHash with
        | some expTarget =>
          if hdr.targetHash != expTarget then .error .targetMismatch else .ok ()
        | none => .ok ()
    | none =>
      match cfg.expectedTargetHash with
      | some expTarget =>
        if hdr.targetHash != expTarget then .error .targetMismatch else .ok ()
      | none => .ok ()

def decodeVarintLoop (delta : List UInt8) :
    Nat → Nat → Nat → Nat → Nat → Except DeltaError (Nat × Nat)
  | 0, _, _, _, _ => .error .invalidFormat
  | rem + 1, idx, pos, acc, mult =>
    match delta[pos]? with
    | none => .error .invalidFormat
    | some byte =>
      let b := byte.toNat
      let low := b % 128
      let value := acc + low * mult
      if value > MAX_SAFE_INT then
        .error .invalidFormat
      else if b < 128 then
        if idx > 0 && b == 0 then
          .error .invalidFormat
        else
          .ok (value, pos + 1)
      else
        decodeVarintLoop delta rem (idx + 1) (pos + 1) value (mult * 128)

def decodeVarintSpec (delta : List UInt8) (pos : Nat) : Except DeltaError (Nat × Nat) :=
  decodeVarintLoop delta 8 0 pos 0 1

def execCopyStep
    (base delta : List UInt8) (targetSize cursor : Nat) (acc : List UInt8) :
    Except DeltaError (Nat × List UInt8) :=
  match decodeVarintSpec delta cursor with
  | .error e => .error e
  | .ok (srcOffset, pos1) =>
    match decodeVarintSpec delta pos1 with
    | .error e => .error e
    | .ok (len, pos2) =>
      if len == 0 then
        .error .invalidFormat
      else if srcOffset > base.length || len > base.length - srcOffset then
        .error .boundsExceeded
      else if len > targetSize - acc.length then
        .error .boundsExceeded
      else
        .ok (pos2, acc ++ sliceBytes base srcOffset len)

def execInsertStep
    (delta : List UInt8) (targetSize cursor : Nat) (acc : List UInt8) :
    Except DeltaError (Nat × List UInt8) :=
  match decodeVarintSpec delta cursor with
  | .error e => .error e
  | .ok (len, dataStart) =>
    if len == 0 then
      .error .invalidFormat
    else if len > delta.length - dataStart then
      .error .boundsExceeded
    else if len > targetSize - acc.length then
      .error .boundsExceeded
    else
      .ok (dataStart + len, acc ++ sliceBytes delta dataStart len)

def execStreamLoop
    (base delta : List UInt8) (targetSize maxOps : Nat) :
    Nat → Nat → Nat → List UInt8 → Except DeltaError (List UInt8)
  | 0, _, _, _ => .error .invalidFormat
  | fuel + 1, cursor, opCount, acc =>
    match delta[cursor]? with
    | none => .error .invalidFormat
    | some opcode =>
      let cursor1 := cursor + 1
      if opcode == OP_END then
        if cursor1 != delta.length then
          .error .invalidFormat
        else if acc.length != targetSize then
          .error .invalidFormat
        else
          .ok acc
      else
        let opCount1 := opCount + 1
        if opCount1 > maxOps then
          .error .sizeExceeded
        else if opcode == OP_COPY then
          match execCopyStep base delta targetSize cursor1 acc with
          | .error e => .error e
          | .ok (cursor2, acc2) =>
            execStreamLoop base delta targetSize maxOps fuel cursor2 opCount1 acc2
        else if opcode == OP_INSERT then
          match execInsertStep delta targetSize cursor1 acc with
          | .error e => .error e
          | .ok (cursor2, acc2) =>
            execStreamLoop base delta targetSize maxOps fuel cursor2 opCount1 acc2
        else
          .error .invalidFormat

def executeDeltaStreamSpec
    (base delta : List UInt8) (targetSize maxOps : Nat) :
    Except DeltaError (List UInt8) :=
  execStreamLoop base delta targetSize maxOps (delta.length + 1) HEADER_SIZE 0 []

def applyBlockDeltaSpec
    (hashFn : List UInt8 → List UInt8)
    (base delta : List UInt8)
    (cfg : ApplyConfig) : Except DeltaError (List UInt8) :=
  match parseDeltaHeaderSpec delta with
  | .error e => .error e
  | .ok hdr =>
    match validateDeltaHeaderSpec hdr cfg with
    | .error e => .error e
    | .ok () =>
      if hashFn base != hdr.baseHash then
        .error .baseMismatch
      else
        match executeDeltaStreamSpec base delta hdr.targetSize cfg.maxOperations with
        | .error e => .error e
        | .ok out =>
          if hashFn out != hdr.targetHash then
            .error .targetMismatch
          else
            .ok out

def initUpdaterState (hashFn : List UInt8 → List UInt8) (baseImage : List UInt8) : UpdaterState :=
  let h := hashFn baseImage
  { phase := .base
  , baseImage := baseImage
  , activeImage := baseImage
  , stagedImage := none
  , baseHash := h
  , activeHash := h }

def rollbackState (st : UpdaterState) : UpdaterState :=
  { st with
    phase := .base
    activeImage := st.baseImage
    stagedImage := none
    activeHash := st.baseHash }

def applyDeltaAtomicSpec
    (hashFn : List UInt8 → List UInt8)
    (st : UpdaterState)
    (sigValid : Bool)
    (delta : List UInt8)
    (cfg : ApplyConfig) : UpdaterState × Except DeltaError (List UInt8) :=
  if !sigValid then
    (rollbackState st, .error .signature)
  else
    match applyBlockDeltaSpec hashFn st.baseImage delta cfg with
    | .error e => (rollbackState st, .error e)
    | .ok out =>
      let st' : UpdaterState :=
        { st with
          phase := .applied
          activeImage := out
          stagedImage := some out
          activeHash := hashFn out }
      (st', .ok out)

def StateInvariant (hashFn : List UInt8 → List UInt8) (st : UpdaterState) : Prop :=
  st.baseHash = hashFn st.baseImage ∧
  st.activeHash = hashFn st.activeImage ∧
  (st.phase = .base → st.activeImage = st.baseImage ∧ st.stagedImage = none) ∧
  (st.phase = .applied → st.stagedImage = some st.activeImage)

-- ============================================================================
-- Header & Bounds Safety Theorems
-- ============================================================================

theorem truncated_header_rejected (delta : List UInt8)
    (h : delta.length < HEADER_SIZE + 1) :
    parseDeltaHeaderSpec delta = .error .invalidFormat := by
  simp [parseDeltaHeaderSpec, h]

theorem invalid_magic_rejected (delta : List UInt8)
    (h : delta.take 4 ≠ DELTA_MAGIC) :
    parseDeltaHeaderSpec delta = .error .invalidFormat := by
  unfold parseDeltaHeaderSpec
  by_cases hlen : delta.length < HEADER_SIZE + 1
  · simp [hlen]
  · simp only [hlen, ↓reduceIte]
    cases delta with
    | nil => rfl
    | cons m0 r1 =>
      cases r1 with
      | nil => rfl
      | cons m1 r2 =>
        cases r2 with
        | nil => rfl
        | cons m2 r3 =>
          cases r3 with
          | nil => rfl
          | cons m3 r4 =>
            have hMagic : (m0 != 0x44 || m1 != 0x4e || m2 != 0x58 || m3 != 0x44) = true := by
              cases h0 : (m0 == (0x44 : UInt8)) <;>
              cases h1 : (m1 == (0x4e : UInt8)) <;>
              cases h2 : (m2 == (0x58 : UInt8)) <;>
              cases h3 : (m3 == (0x44 : UInt8)) <;>
              simp_all [bne, DELTA_MAGIC]
            cases r4 with
            | nil => rfl
            | cons v0 r5 =>
              cases r5 with
              | nil => rfl
              | cons v1 r6 =>
                cases r6 with
                | nil => rfl
                | cons fl0 r7 =>
                  cases r7 with
                  | nil => rfl
                  | cons fl1 r8 =>
                    cases r8 with
                    | nil => rfl
                    | cons bs0 r9 =>
                      cases r9 with
                      | nil => rfl
                      | cons bs1 r10 =>
                        cases r10 with
                        | nil => rfl
                        | cons bs2 r11 =>
                          cases r11 with
                          | nil => rfl
                          | cons bs3 r12 =>
                            cases r12 with
                            | nil => rfl
                            | cons ts0 r13 =>
                              cases r13 with
                              | nil => rfl
                              | cons ts1 r14 =>
                                cases r14 with
                                | nil => rfl
                                | cons ts2 r15 =>
                                  cases r15 with
                                  | nil => rfl
                                  | cons ts3 r16 =>
                                    cases r16 with
                                    | nil => rfl
                                    | cons ts4 r17 =>
                                      cases r17 with
                                      | nil => rfl
                                      | cons ts5 r18 =>
                                        cases r18 with
                                        | nil => rfl
                                        | cons ts6 r19 =>
                                          cases r19 with
                                          | nil => rfl
                                          | cons ts7 after20 =>
                                            simp [hMagic]

theorem unsupported_version_rejected (hdr : ParsedDeltaHeader) (cfg : ApplyConfig)
    (h : hdr.version ≠ DELTA_FORMAT_VERSION) :
    validateDeltaHeaderSpec hdr cfg = .error .unsupportedVersion := by
  unfold validateDeltaHeaderSpec
  have hne : (hdr.version != DELTA_FORMAT_VERSION) = true := by simp [bne, h]
  simp [hne]

theorem validate_header_guarantees_bounds (hdr : ParsedDeltaHeader) (cfg : ApplyConfig)
    (h : validateDeltaHeaderSpec hdr cfg = .ok ()) :
    hdr.version = DELTA_FORMAT_VERSION ∧
    hdr.flags = 0 ∧
    MIN_BLOCK_SIZE ≤ hdr.blockSize ∧
    hdr.blockSize ≤ MAX_BLOCK_SIZE ∧
    hdr.targetSize ≤ cfg.maxTargetBytes := by
  unfold validateDeltaHeaderSpec at h
  by_cases hv : (hdr.version != DELTA_FORMAT_VERSION) = true
  · simp [hv] at h
  · simp only [hv, ↓reduceIte] at h
    by_cases hf : (hdr.flags != 0) = true
    · simp [hf] at h
    · simp only [hf, ↓reduceIte] at h
      by_cases hb : (decide (hdr.blockSize < MIN_BLOCK_SIZE) || decide (hdr.blockSize > MAX_BLOCK_SIZE)) = true
      · simp [hb] at h
      · simp only [hb, ↓reduceIte] at h
        by_cases ht : hdr.targetSize > cfg.maxTargetBytes
        · simp [ht] at h
        · have hvEq : hdr.version = DELTA_FORMAT_VERSION := by
            simp [bne] at hv; exact hv
          have hfEq : hdr.flags = 0 := by
            simp [bne] at hf; exact hf
          have hMin : MIN_BLOCK_SIZE ≤ hdr.blockSize := by
            simp [Bool.or_eq_true] at hb; omega
          have hMax : hdr.blockSize ≤ MAX_BLOCK_SIZE := by
            simp [Bool.or_eq_true] at hb; omega
          exact ⟨hvEq, hfEq, hMin, hMax, Nat.le_of_not_lt ht⟩

theorem copy_step_in_bounds
    (base delta : List UInt8) (targetSize cursor : Nat) (acc : List UInt8)
    (next : Nat) (out : List UInt8)
    (hAcc : acc.length ≤ targetSize)
    (hOk : execCopyStep base delta targetSize cursor acc = .ok (next, out)) :
    ∃ srcOffset len,
      len > 0 ∧
      srcOffset + len ≤ base.length ∧
      acc.length + len ≤ targetSize ∧
      out.length = acc.length + len ∧
      out.length ≤ targetSize := by
  unfold execCopyStep at hOk
  cases h1 : decodeVarintSpec delta cursor with
  | error e => simp [h1] at hOk
  | ok p1 =>
    rcases p1 with ⟨srcOffset, pos1⟩
    simp only [h1] at hOk
    cases h2 : decodeVarintSpec delta pos1 with
    | error e => simp [h2] at hOk
    | ok p2 =>
      rcases p2 with ⟨len, pos2⟩
      simp only [h2] at hOk
      by_cases hZero : (len == 0) = true
      · simp [hZero] at hOk
      · simp only [hZero, ↓reduceIte] at hOk
        by_cases hBase : (decide (srcOffset > base.length) || decide (len > base.length - srcOffset)) = true
        · simp [hBase] at hOk
        · simp only [hBase, ↓reduceIte] at hOk
          by_cases hOut : len > targetSize - acc.length
          · simp [hOut] at hOk
          · simp only [hOut, ↓reduceIte] at hOk
            injection hOk with hPair
            injection hPair with _ hOutEq
            have hLenPos : len > 0 := by
              have hne : len ≠ 0 := by simp at hZero; exact hZero
              omega
            have hBaseBound : srcOffset + len ≤ base.length := by
              simp [Bool.or_eq_true] at hBase; omega
            have hOutBound : acc.length + len ≤ targetSize := by omega
            have hSliceLen : (sliceBytes base srcOffset len).length = len :=
              sliceBytes_length base srcOffset len hBaseBound
            refine ⟨srcOffset, len, hLenPos, hBaseBound, hOutBound, ?_, ?_⟩
            · rw [← hOutEq, List.length_append, hSliceLen]
            · rw [← hOutEq, List.length_append, hSliceLen]; omega

theorem insert_step_in_bounds
    (delta : List UInt8) (targetSize cursor : Nat) (acc : List UInt8)
    (next : Nat) (out : List UInt8)
    (hAcc : acc.length ≤ targetSize)
    (hOk : execInsertStep delta targetSize cursor acc = .ok (next, out)) :
    ∃ dataStart len,
      len > 0 ∧
      dataStart + len ≤ delta.length ∧
      acc.length + len ≤ targetSize ∧
      out.length = acc.length + len ∧
      out.length ≤ targetSize := by
  unfold execInsertStep at hOk
  cases h1 : decodeVarintSpec delta cursor with
  | error e => simp [h1] at hOk
  | ok p1 =>
    rcases p1 with ⟨len, dataStart⟩
    simp only [h1] at hOk
    by_cases hZero : (len == 0) = true
    · simp [hZero] at hOk
    · simp only [hZero, ↓reduceIte] at hOk
      by_cases hDelta : len > delta.length - dataStart
      · simp [hDelta] at hOk
      · simp only [hDelta, ↓reduceIte] at hOk
        by_cases hOut : len > targetSize - acc.length
        · simp [hOut] at hOk
        · simp only [hOut, ↓reduceIte] at hOk
          injection hOk with hPair
          injection hPair with _ hOutEq
          have hLenPos : len > 0 := by
            have hne : len ≠ 0 := by simp at hZero; exact hZero
            omega
          have hDeltaLe : len ≤ delta.length - dataStart := Nat.le_of_not_lt hDelta
          have hDeltaBound : dataStart + len ≤ delta.length := by omega
          have hOutBound : acc.length + len ≤ targetSize := by omega
          have hSliceLen : (sliceBytes delta dataStart len).length = len :=
            sliceBytes_length delta dataStart len hDeltaBound
          refine ⟨dataStart, len, hLenPos, hDeltaBound, hOutBound, ?_, ?_⟩
          · rw [← hOutEq, List.length_append, hSliceLen]
          · rw [← hOutEq, List.length_append, hSliceLen]; omega

theorem execStreamLoop_exact_target_length
    (base delta : List UInt8) (targetSize maxOps fuel cursor opCount : Nat)
    (acc out : List UInt8)
    (hOk : execStreamLoop base delta targetSize maxOps fuel cursor opCount acc = .ok out) :
    out.length = targetSize := by
  induction fuel generalizing cursor opCount acc with
  | zero => simp [execStreamLoop] at hOk
  | succ fuel ih =>
    unfold execStreamLoop at hOk
    cases hOp : delta[cursor]? with
    | none => simp [hOp] at hOk
    | some opcode =>
      simp only [hOp] at hOk
      by_cases hEnd : (opcode == OP_END) = true
      · simp only [hEnd, ↓reduceIte] at hOk
        by_cases hTrail : (cursor + 1 != delta.length) = true
        · simp [hTrail] at hOk
        · simp only [hTrail, ↓reduceIte] at hOk
          by_cases hLen : (acc.length != targetSize) = true
          · simp [hLen] at hOk
          · simp only [hLen, ↓reduceIte] at hOk
            injection hOk with hEq
            subst hEq
            simp [bne] at hLen
            exact hLen
      · simp only [hEnd, ↓reduceIte] at hOk
        by_cases hMax : opCount + 1 > maxOps
        · simp [hMax] at hOk
        · simp only [hMax, ↓reduceIte] at hOk
          by_cases hCopy : (opcode == OP_COPY) = true
          · simp only [hCopy, ↓reduceIte] at hOk
            cases hStep : execCopyStep base delta targetSize (cursor + 1) acc with
            | error e => simp [hStep] at hOk
            | ok res =>
              simp only [hStep] at hOk
              exact ih res.1 (opCount + 1) res.2 hOk
          · simp only [hCopy, ↓reduceIte] at hOk
            by_cases hIns : (opcode == OP_INSERT) = true
            · simp only [hIns, ↓reduceIte] at hOk
              cases hStep : execInsertStep delta targetSize (cursor + 1) acc with
              | error e => simp [hStep] at hOk
              | ok res =>
                simp only [hStep] at hOk
                exact ih res.1 (opCount + 1) res.2 hOk
            · simp [hIns] at hOk

theorem execute_delta_stream_exact_target_length
    (base delta : List UInt8) (targetSize maxOps : Nat) (out : List UInt8)
    (hOk : executeDeltaStreamSpec base delta targetSize maxOps = .ok out) :
    out.length = targetSize :=
  execStreamLoop_exact_target_length base delta targetSize maxOps (delta.length + 1) HEADER_SIZE 0 [] out hOk

-- ============================================================================
-- Atomic Apply / Rollback State Machine Safety Theorems
-- ============================================================================

theorem rollback_idempotent (st : UpdaterState) :
    rollbackState (rollbackState st) = rollbackState st := rfl

theorem rollback_restores_base_image (st : UpdaterState) :
    (rollbackState st).phase = .base ∧
    (rollbackState st).activeImage = st.baseImage ∧
    (rollbackState st).stagedImage = none ∧
    (rollbackState st).activeHash = st.baseHash := by
  simp [rollbackState]

theorem invalid_signature_never_applies
    (hashFn : List UInt8 → List UInt8) (st : UpdaterState)
    (delta : List UInt8) (cfg : ApplyConfig) :
    let res := applyDeltaAtomicSpec hashFn st false delta cfg
    res.1 = rollbackState st ∧
    res.1.phase ≠ .applied ∧
    res.1.activeImage = st.baseImage ∧
    res.2 = .error .signature := by
  simp [applyDeltaAtomicSpec, rollbackState]

theorem base_hash_mismatch_never_applies
    (hashFn : List UInt8 → List UInt8) (st : UpdaterState)
    (sigValid : Bool) (delta : List UInt8) (cfg : ApplyConfig)
    (hdr : ParsedDeltaHeader)
    (hHdr : parseDeltaHeaderSpec delta = .ok hdr)
    (hMismatch : hashFn st.baseImage ≠ hdr.baseHash) :
    let res := applyDeltaAtomicSpec hashFn st sigValid delta cfg
    res.1 = rollbackState st ∧
    res.1.phase ≠ .applied ∧
    res.1.activeImage = st.baseImage := by
  cases sigValid with
  | false => simp [applyDeltaAtomicSpec, rollbackState]
  | true =>
    have hNe : (hashFn st.baseImage != hdr.baseHash) = true := by simp [bne, hMismatch]
    cases hv : validateDeltaHeaderSpec hdr cfg with
    | error e => simp [applyDeltaAtomicSpec, applyBlockDeltaSpec, hHdr, hv, rollbackState]
    | ok _ => simp [applyDeltaAtomicSpec, applyBlockDeltaSpec, hHdr, hv, hNe, rollbackState]

theorem target_hash_mismatch_never_applies
    (hashFn : List UInt8 → List UInt8) (st : UpdaterState)
    (sigValid : Bool) (delta : List UInt8) (cfg : ApplyConfig)
    (hdr : ParsedDeltaHeader) (out : List UInt8)
    (hHdr : parseDeltaHeaderSpec delta = .ok hdr)
    (hExec : executeDeltaStreamSpec st.baseImage delta hdr.targetSize cfg.maxOperations = .ok out)
    (hMismatch : hashFn out ≠ hdr.targetHash) :
    let res := applyDeltaAtomicSpec hashFn st sigValid delta cfg
    res.1 = rollbackState st ∧
    res.1.phase ≠ .applied ∧
    res.1.activeImage = st.baseImage := by
  cases sigValid with
  | false => simp [applyDeltaAtomicSpec, rollbackState]
  | true =>
    have hNe : (hashFn out != hdr.targetHash) = true := by simp [bne, hMismatch]
    cases hv : validateDeltaHeaderSpec hdr cfg with
    | error e => simp [applyDeltaAtomicSpec, applyBlockDeltaSpec, hHdr, hv, rollbackState]
    | ok _ =>
      cases hb : (hashFn st.baseImage != hdr.baseHash) with
      | true => simp [applyDeltaAtomicSpec, applyBlockDeltaSpec, hHdr, hv, hb, rollbackState]
      | false =>
        simp [applyDeltaAtomicSpec, applyBlockDeltaSpec, hHdr, hv, hb, hExec, hNe, rollbackState]

theorem any_error_rolls_back_to_base
    (hashFn : List UInt8 → List UInt8) (st : UpdaterState)
    (sigValid : Bool) (delta : List UInt8) (cfg : ApplyConfig)
    (e : DeltaError)
    (hErr : (applyDeltaAtomicSpec hashFn st sigValid delta cfg).2 = .error e) :
    (applyDeltaAtomicSpec hashFn st sigValid delta cfg).1 = rollbackState st ∧
    (applyDeltaAtomicSpec hashFn st sigValid delta cfg).1.phase = .base ∧
    (applyDeltaAtomicSpec hashFn st sigValid delta cfg).1.activeImage = st.baseImage := by
  unfold applyDeltaAtomicSpec at hErr ⊢
  cases sigValid with
  | false => simp [rollbackState]
  | true =>
    cases hApply : applyBlockDeltaSpec hashFn st.baseImage delta cfg with
    | error err => simp [rollbackState]
    | ok out => simp [hApply] at hErr

theorem applied_implies_verified
    (hashFn : List UInt8 → List UInt8) (st : UpdaterState)
    (sigValid : Bool) (delta : List UInt8) (cfg : ApplyConfig)
    (hApplied : (applyDeltaAtomicSpec hashFn st sigValid delta cfg).1.phase = .applied) :
    sigValid = true ∧
    ∃ hdr out,
      parseDeltaHeaderSpec delta = .ok hdr ∧
      validateDeltaHeaderSpec hdr cfg = .ok () ∧
      hashFn st.baseImage = hdr.baseHash ∧
      executeDeltaStreamSpec st.baseImage delta hdr.targetSize cfg.maxOperations = .ok out ∧
      hashFn out = hdr.targetHash ∧
      out.length = hdr.targetSize ∧
      (applyDeltaAtomicSpec hashFn st sigValid delta cfg).1.activeImage = out := by
  cases sigValid with
  | false => simp [applyDeltaAtomicSpec, rollbackState] at hApplied
  | true =>
    have hApp := hApplied
    unfold applyDeltaAtomicSpec applyBlockDeltaSpec at hApp
    simp only [Bool.not_true, Bool.false_eq_true, ↓reduceIte] at hApp
    cases hHdr : parseDeltaHeaderSpec delta with
    | error e => simp [hHdr, rollbackState] at hApp
    | ok hdr =>
      simp only [hHdr] at hApp
      cases hVal : validateDeltaHeaderSpec hdr cfg with
      | error e => simp [hVal, rollbackState] at hApp
      | ok u =>
        cases u
        simp only [hVal] at hApp
        cases hBase : (hashFn st.baseImage != hdr.baseHash) with
        | true => simp [hBase, rollbackState] at hApp
        | false =>
          simp only [hBase, Bool.false_eq_true, ↓reduceIte] at hApp
          cases hExec : executeDeltaStreamSpec st.baseImage delta hdr.targetSize cfg.maxOperations with
          | error e => simp [hExec, rollbackState] at hApp
          | ok out =>
            simp only [hExec] at hApp
            cases hTgt : (hashFn out != hdr.targetHash) with
            | true => simp [hTgt, rollbackState] at hApp
            | false =>
              have hBaseEq : hashFn st.baseImage = hdr.baseHash := by
                simp [bne] at hBase; exact hBase
              have hTgtEq : hashFn out = hdr.targetHash := by
                simp [bne] at hTgt; exact hTgt
              have hLen : out.length = hdr.targetSize :=
                execute_delta_stream_exact_target_length st.baseImage delta hdr.targetSize cfg.maxOperations out hExec
              refine ⟨rfl, hdr, out, rfl, hVal, hBaseEq, hExec, hTgtEq, hLen, ?_⟩
              simp [applyDeltaAtomicSpec, applyBlockDeltaSpec, hHdr, hVal, hBase, hExec, hTgt]

theorem init_satisfies_invariant
    (hashFn : List UInt8 → List UInt8) (baseImage : List UInt8) :
    StateInvariant hashFn (initUpdaterState hashFn baseImage) := by
  simp [StateInvariant, initUpdaterState]

theorem rollback_preserves_invariant
    (hashFn : List UInt8 → List UInt8) (st : UpdaterState)
    (hInv : StateInvariant hashFn st) :
    StateInvariant hashFn (rollbackState st) := by
  rcases hInv with ⟨hBase, _, _, _⟩
  simp [StateInvariant, rollbackState, hBase]

theorem apply_atomic_preserves_invariant
    (hashFn : List UInt8 → List UInt8) (st : UpdaterState)
    (sigValid : Bool) (delta : List UInt8) (cfg : ApplyConfig)
    (hInv : StateInvariant hashFn st) :
    StateInvariant hashFn (applyDeltaAtomicSpec hashFn st sigValid delta cfg).1 := by
  unfold applyDeltaAtomicSpec
  cases sigValid with
  | false => exact rollback_preserves_invariant hashFn st hInv
  | true =>
    cases hApply : applyBlockDeltaSpec hashFn st.baseImage delta cfg with
    | error e => exact rollback_preserves_invariant hashFn st hInv
    | ok out =>
      rcases hInv with ⟨hBase, _, _, _⟩
      simp [StateInvariant, hBase]

-- @denext.export name="validateDeltaHeaderSpec" input=json output=json inputType="{ header: ParsedDeltaHeader; config: ApplyConfig }" outputType="{ ok: boolean; error?: string }" description="Formally verified DNXD binary delta patch header validator"
@[export denext_validate_delta_header_spec]
def exportValidateDeltaHeader (hdr : ParsedDeltaHeader) (cfg : ApplyConfig) :
    Except DeltaError Unit :=
  validateDeltaHeaderSpec hdr cfg

-- @denext.export name="executeDeltaStreamSpec" input=json output=json inputType="{ base: number[]; delta: number[]; targetSize: number; maxOperations: number }" outputType="{ ok: boolean; bytes?: number[]; error?: string }" description="Formally verified DNXD binary delta operation stream bounds-checked executor"
@[export denext_execute_delta_stream_spec]
def exportExecuteDeltaStream (base delta : List UInt8) (targetSize maxOps : Nat) :
    Except DeltaError (List UInt8) :=
  executeDeltaStreamSpec base delta targetSize maxOps

end DenextSecurity.DeltaUpdater
