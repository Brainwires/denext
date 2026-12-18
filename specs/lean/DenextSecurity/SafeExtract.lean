/-
  Formal specification of Denext's archive extraction path confinement (`src/build/safe-extract.ts`):
  1. `safeEntryPathSpec`: every archive entry path is normalized to `/`-separated relative segments
     with no NUL byte, no backslash, no leading `/`, no `:` (Windows drive letter / NTFS ADS), and
     no `..` segment (tar-slip / zip-slip defense).
  2. `symlinkStaysInsideSpec`: every symlink target is relative, has no NUL / backslash / leading
     `/` / Windows drive letter, and lexically resolving `..` segments from the link's parent
     directory never underflows past the extraction root (depth < 0).
-/

namespace DenextSecurity.SafeExtract

def hasChar (s : String) (c : Char) : Bool :=
  s.toList.contains c

def isAsciiLetter (c : Char) : Bool :=
  ('A' ≤ c && c ≤ 'Z') || ('a' ≤ c && c ≤ 'z')

def startsWithDriveLetter (s : String) : Bool :=
  match s.toList with
  | c :: ':' :: _ => isAsciiLetter c
  | _ => false

def normalizeSegments : List String → Option (List String)
  | [] => some []
  | seg :: rest =>
    if seg == "" || seg == "." then
      normalizeSegments rest
    else if seg == ".." then
      none
    else
      match normalizeSegments rest with
      | none => none
      | some tail => some (seg :: tail)

def safeEntryPathSpec (raw : String) : Option String :=
  if hasChar raw '\x00' then none
  else if hasChar raw '\\' then none
  else if raw.startsWith "/" then none
  else if startsWithDriveLetter raw || hasChar raw ':' then none
  else
    match normalizeSegments (raw.splitOn "/") with
    | none => none
    | some parts => some (String.intercalate "/" parts)

def walkTargetDepth (depth : Nat) : List String → Bool
  | [] => true
  | seg :: rest =>
    if seg == "" || seg == "." then
      walkTargetDepth depth rest
    else if seg == ".." then
      match depth with
      | 0 => false
      | d + 1 => walkTargetDepth d rest
    else
      walkTargetDepth (depth + 1) rest

def parentDepth (linkPath : String) : Nat :=
  let parts := linkPath.splitOn "/"
  parts.length - 1

def symlinkStaysInsideSpec (linkPath : String) (target : String) : Bool :=
  if target.isEmpty || target.startsWith "/" || hasChar target '\\' || hasChar target '\x00' then
    false
  else if startsWithDriveLetter target then
    false
  else
    walkTargetDepth (parentDepth linkPath) (target.splitOn "/")

theorem nul_entry_always_rejected (raw : String) (h : hasChar raw '\x00' = true) :
    safeEntryPathSpec raw = none := by
  simp [safeEntryPathSpec, h]

theorem backslash_entry_always_rejected (raw : String) (h : hasChar raw '\\' = true) :
    safeEntryPathSpec raw = none := by
  unfold safeEntryPathSpec
  cases hn : hasChar raw '\x00' <;> simp [hn, h]

theorem absolute_entry_always_rejected (raw : String) (h : raw.startsWith "/" = true) :
    safeEntryPathSpec raw = none := by
  unfold safeEntryPathSpec
  cases hn : hasChar raw '\x00'
  · cases hb : hasChar raw '\\' <;> simp [hn, hb, h]
  · simp [hn]

theorem colon_entry_always_rejected (raw : String) (h : hasChar raw ':' = true) :
    safeEntryPathSpec raw = none := by
  unfold safeEntryPathSpec
  cases hn : hasChar raw '\x00'
  · cases hb : hasChar raw '\\'
    · cases ha : raw.startsWith "/" <;> simp [hn, hb, ha, h]
    · simp [hn, hb]
  · simp [hn]

theorem normalize_segments_rejects_dotdot (segs : List String) (h : ".." ∈ segs) :
    normalizeSegments segs = none := by
  induction segs with
  | nil => cases h
  | cons s rest ih =>
    simp [List.mem_cons] at h
    unfold normalizeSegments
    cases h with
    | inl hEq =>
      subst hEq
      have hne1 : ((".." : String) == "") = false := by decide
      have hne2 : ((".." : String) == ".") = false := by decide
      simp [hne1, hne2]
    | inr hMem =>
      have hRec := ih hMem
      by_cases h1 : (s == "" || s == ".") = true
      · simp [h1, hRec]
      · simp only [h1, ↓reduceIte]
        by_cases h2 : (s == "..") = true
        · simp [h2]
        · simp [h2, hRec]

theorem normalize_segments_no_dotdot (segs parts : List String)
    (h : normalizeSegments segs = some parts) :
    ".." ∉ parts := by
  induction segs generalizing parts with
  | nil =>
    simp [normalizeSegments] at h
    subst h
    simp
  | cons s rest ih =>
    unfold normalizeSegments at h
    by_cases h1 : (s == "" || s == ".") = true
    · simp [h1] at h
      exact ih parts h
    · simp only [h1, ↓reduceIte] at h
      by_cases h2 : (s == "..") = true
      · simp [h2] at h
      · simp only [h2, ↓reduceIte] at h
        cases hr : normalizeSegments rest with
        | none => simp [hr] at h
        | some tail =>
          simp [hr] at h
          subst h
          intro hMem
          simp [List.mem_cons] at hMem
          cases hMem with
          | inl hEq =>
            subst hEq
            have hTrue : ((".." : String) == "..") = true := by decide
            exact h2 hTrue
          | inr hTail => exact ih tail hr hTail

theorem empty_symlink_target_rejected (linkPath : String) :
    symlinkStaysInsideSpec linkPath "" = false := by
  have he : ("" : String).isEmpty = true := by decide
  simp [symlinkStaysInsideSpec, he]

theorem absolute_symlink_target_rejected (linkPath target : String)
    (h : target.startsWith "/" = true) :
    symlinkStaysInsideSpec linkPath target = false := by
  simp [symlinkStaysInsideSpec, h]

theorem backslash_symlink_target_rejected (linkPath target : String)
    (h : hasChar target '\\' = true) :
    symlinkStaysInsideSpec linkPath target = false := by
  simp [symlinkStaysInsideSpec, h]

theorem walk_depth_zero_rejects_dotdot (rest : List String) :
    walkTargetDepth 0 (".." :: rest) = false := by
  have h1 : ((".." : String) == "") = false := by decide
  have h2 : ((".." : String) == ".") = false := by decide
  simp [walkTargetDepth, h1, h2]

-- @denext.export name="safeEntryPathSpec" input=json output=json inputType="{ raw: string }" outputType="string | null" description="Formally verified archive entry path confinement spec"
@[export denext_safe_entry_path_spec]
def exportSafeEntryPath (raw : String) : Option String :=
  safeEntryPathSpec raw

-- @denext.export name="symlinkStaysInsideSpec" input=json output=json inputType="{ linkPath: string; target: string }" outputType="boolean" description="Formally verified archive symlink confinement spec"
@[export denext_symlink_stays_inside_spec]
def exportSymlinkStaysInside (linkPath target : String) : Bool :=
  symlinkStaysInsideSpec linkPath target

end DenextSecurity.SafeExtract
