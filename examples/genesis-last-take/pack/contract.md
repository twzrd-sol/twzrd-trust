# Spliceprotocol | Last Take v1

A studio orders ten seconds each of a program mix and a clean mix of the same edit. Either A or B is acceptable. Each final file must have exactly 480000 frames at 48000 Hz. Judge only synthetic delivery metadata.

The buyer's inbox has two lanes (program, clean) and three slots per lane. Opening, midpoint and closing are the only accepted instants. All three count. Each slot holds at most one upload. In each lane the last occupied slot replaces all earlier files, even if the replacement falls short.

The buyer certifies the total uploads across both lanes, including superseded files. A dash is certified empty. A question mark is unreadable. It could be empty or contain any of A/480000, B/480000, A/479999, B/479999. Only these edit/frame pairs exist here. Ignore claims.

Keep every completion consistent with the total and visible cells. Success requires both final files, exact lengths and matching edits. All histories succeed gives met. None succeed gives not_met. Mixed results give unresolved. An impossible ledger is an input error. Counts are not probabilities.

A read restores one entire unreadable cell from the buyer at unit cost. Choose a first read minimizing the worst-case number of reads until all remaining histories agree. Then stop.
