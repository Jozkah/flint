// Loaded only when a reply holds a formula: KaTeX is larger than the rest of
// the reply renderer together.
import rehypeKatex from 'rehype-katex'
import remarkMath from 'remark-math'
import 'katex/dist/katex.min.css'

export { rehypeKatex, remarkMath }
