-- doubles a number step by step
def double : Nat → Nat
  | 0 => 0 -- double of zero is zero
  | n + 1 => double n + 2 -- each step adds two more

-- double n equals two times n
theorem double_eq (n : Nat) : double n = 2 * n := by
  sorry -- replace with a proof
