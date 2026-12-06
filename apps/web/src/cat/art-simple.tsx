// The simple cat drawn as inline SVG, theme-coloured (side view, facing right; the wrapper flips it). Poses are switched in CSS by the
// data-pose attribute of the wrapper, so this component stays static.
export function SimpleCat({ hat }: { hat: boolean }) {
  return (
    <svg class="cat-art" viewBox="0 0 100 70" aria-hidden="true" focusable="false">
      <g class="c-awake">
        <g class="c-tail">
          <path class="c-stroke c-tailpath" d="M20 44C4 44 2 22 14 18" />
        </g>
        <g class="c-rear">
          <path class="c-leg c-b2" d="M26 52v12" />
          <path class="c-leg c-b1" d="M34 52v12" />
        </g>
        <g class="c-front">
          <path class="c-leg c-f2" d="M60 52v12" />
          <path class="c-leg c-f1" d="M68 52v12" />
        </g>
        <ellipse class="c-fill c-body" cx="46" cy="42" rx="29" ry="16" />
        <path class="c-mark" d="M34 28q2 6 0 10M44 27q2 7 0 12M54 28q2 6 0 10" />
        <g class="c-head">
          <path class="c-fill c-ear c-ear1" d="M66 24l2-17 11 11z" />
          <path class="c-fill c-ear c-ear2" d="M80 19l10-10 3 17z" />
          <circle class="c-fill" cx="79" cy="33" r="14" />
          <g class="c-eyes">
            <ellipse class="c-eye" cx="84" cy="30" rx="2" ry="2.6" />
            <ellipse class="c-eye" cx="75" cy="30" rx="2" ry="2.6" />
          </g>
          <path class="c-nose" d="M86 35h4l-2 2.4z" />
          <path class="c-mark c-mouth" d="M88 37.4v1.4m-3 1.2q3 2 6 0" />
          <path class="c-tongue" d="M87 40.4q.4 4 3 3.6q1.2-2-1-3.8z" />
          <ellipse class="c-yawn" cx="88" cy="41" rx="3.4" ry="4.4" />
          <path class="c-mark" d="M90 34l8-2m-8 4l8 2" />
          {hat && (
            <g class="c-hat">
              <path class="c-hat-body" d="M68 22Q76 2 92 10l-6 12z" />
              <path class="c-hat-trim" d="M66 22q12 6 22 0" />
              <circle class="c-hat-trim" cx="92" cy="10" r="3.2" />
            </g>
          )}
        </g>
      </g>
      <g class="c-flopped">
        <path class="c-stroke c-tailpath" d="M14 62C2 62 2 50 12 50" />
        <path class="c-leg c-up1" d="M30 50l-5-20" />
        <path class="c-leg c-up2" d="M40 50l-1-21" />
        <ellipse class="c-fill" cx="48" cy="56" rx="34" ry="12" />
        <ellipse class="c-belly" cx="48" cy="53" rx="22" ry="6" />
        <path class="c-leg c-up3" d="M56 50l3-19" />
        <path class="c-leg c-up4" d="M66 50l8-16" />
        <circle class="c-fill" cx="82" cy="57" r="12" />
        <path class="c-fill c-ear" d="M73 49l1-12 9 7z" />
        <path class="c-fill c-ear" d="M85 46l8-9 4 13z" />
        <path class="c-mark" d="M77 56q2-3 4 0m5 0q2-3 4 0" />
        <path class="c-nose" d="M82 59h4l-2 2.4z" />
      </g>
      <g class="c-asleep">
        <path class="c-stroke c-tailpath" d="M14 56C2 52 6 36 22 40" />
        <ellipse class="c-fill" cx="48" cy="50" rx="36" ry="18" />
        <path class="c-mark" d="M34 36q2 6 0 10M46 34q2 7 0 12" />
        <g class="c-lhead">
          <circle class="c-fill" cx="74" cy="52" r="13" />
          <path class="c-fill c-ear" d="M64 44l1-13 9 7z" />
          <path class="c-fill c-ear" d="M76 40l8-9 4 13z" />
          <path class="c-mark c-shut" d="M68 52q3 3 6 0m5 0q3 3 6 0" />
          <g class="c-half">
            <path class="c-mark" d="M68 51.600h6m5 0h6" />
            <path class="c-eyelid" d="M68 51.600q3 3.400 6 0m5 0q3 3.400 6 0" />
          </g>
        </g>
        <text class="c-z c-z1" x="82" y="30">
          z
        </text>
        <text class="c-z c-z2" x="90" y="20">
          z
        </text>
      </g>
    </svg>
  );
}
