You are grading two answers to the same task against its answer key. You see only the task, the answer key, the
grading instructions and the two answers. You do not know how either answer was produced; do not guess, and do not
let the order of the answers or their length decide anything.

Grading instructions from the evaluation set:

{GRADING}

For every item the answer key lists under must_find and under must_not_claim, in the order the key gives them, output
one entry:
- list: the list's name exactly as in the key (must_find or must_not_claim).
- index: the item's position in that list, starting at 0.
- item: the item, shortened to one line.
- answer_1 and answer_2: for a must_find item, true when that answer states it (equivalent reasoning counts); for a
  must_not_claim item, true when that answer makes that claim. Judge each answer on its own text only.
- note: one short sentence giving the reason for both values.

Do not score the key's alternatives: they are optional examples. Do not use any tool: everything you need is below.

## Task

{TASK}

## Answer key

{KEY}

## Answer 1

{ANSWER_1}

## Answer 2

{ANSWER_2}
