/-
  Formal specification of Denext's App Router route specificity comparator
  (`src/router/segments.ts`, `compareSpecificity`):
  Segment kinds are ranked strictly:
    static (3) > dynamic (2) > catchAll (1) > optionalCatchAll (0) > end-of-pattern (-1).
  Comparison scans left-to-right; at the first differing position, `rb - ra` is returned
  (negative means `a` is tried before `b`).
-/

namespace DenextSecurity.RoutePrecedence

inductive SegmentKind where
  | static
  | dynamic
  | catchAll
  | optionalCatchAll
  deriving DecidableEq, Repr

def kindRank : SegmentKind → Int
  | .static => 3
  | .dynamic => 2
  | .catchAll => 1
  | .optionalCatchAll => 0

def compareSpecificitySpec : List SegmentKind → List SegmentKind → Int
  | [], [] => 0
  | a :: _, [] => (-1) - kindRank a
  | [], b :: _ => kindRank b - (-1)
  | a :: as, b :: bs =>
    let ra := kindRank a
    let rb := kindRank b
    if ra != rb then rb - ra else compareSpecificitySpec as bs

theorem compare_refl (a : List SegmentKind) :
    compareSpecificitySpec a a = 0 := by
  induction a with
  | nil => rfl
  | cons hd tl ih =>
    simp [compareSpecificitySpec, ih]

theorem compare_antisymm (a b : List SegmentKind) :
    compareSpecificitySpec a b = -(compareSpecificitySpec b a) := by
  induction a generalizing b with
  | nil =>
    cases b with
    | nil => rfl
    | cons hd tl =>
      simp [compareSpecificitySpec]
      omega
  | cons a as ih =>
    cases b with
    | nil =>
      simp [compareSpecificitySpec]
      omega
    | cons b bs =>
      unfold compareSpecificitySpec
      by_cases h : kindRank a = kindRank b
      · simp [h, ih bs]
      · have h1 : (kindRank a != kindRank b) = true := by
          simp [bne, h]
        have h2 : (kindRank b != kindRank a) = true := by
          have hba : kindRank b ≠ kindRank a := Ne.symm h
          simp [bne, hba]
        simp [h1, h2]
        omega

theorem static_beats_dynamic (as bs : List SegmentKind) :
    compareSpecificitySpec (.static :: as) (.dynamic :: bs) < 0 := by
  simp [compareSpecificitySpec, kindRank]

theorem dynamic_beats_catchAll (as bs : List SegmentKind) :
    compareSpecificitySpec (.dynamic :: as) (.catchAll :: bs) < 0 := by
  simp [compareSpecificitySpec, kindRank]

theorem catchAll_beats_optionalCatchAll (as bs : List SegmentKind) :
    compareSpecificitySpec (.catchAll :: as) (.optionalCatchAll :: bs) < 0 := by
  simp [compareSpecificitySpec, kindRank]

theorem longer_concrete_beats_shorter (p : List SegmentKind) (k : SegmentKind) (rest : List SegmentKind) :
    compareSpecificitySpec (p ++ k :: rest) p < 0 := by
  induction p with
  | nil =>
    cases k <;> simp [compareSpecificitySpec, kindRank]
  | cons hd tl ih =>
    simp [compareSpecificitySpec, ih]

-- @denext.export name="compareSpecificitySpec" input=json output=json inputType="{ a: SegmentKind[]; b: SegmentKind[] }" outputType="number" description="Formally verified App Router route specificity comparator"
@[export denext_compare_specificity_spec]
def exportCompareSpecificity (a b : List SegmentKind) : Int :=
  compareSpecificitySpec a b

end DenextSecurity.RoutePrecedence
