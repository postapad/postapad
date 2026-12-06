// The cat drawn as inline SVG (side view, facing right; the wrapper flips it). Poses are switched in CSS by the
// data-pose attribute of the wrapper, so this component stays static.
export function CatArt({ hat }: { hat: boolean }) {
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
      <g class="c-asleep">
        <path class="c-stroke c-tailpath" d="M14 56C2 52 6 36 22 40" />
        <ellipse class="c-fill" cx="48" cy="50" rx="36" ry="18" />
        <path class="c-mark" d="M34 36q2 6 0 10M46 34q2 7 0 12" />
        <circle class="c-fill" cx="74" cy="52" r="13" />
        <path class="c-fill c-ear" d="M64 44l1-13 9 7z" />
        <path class="c-fill c-ear" d="M76 40l8-9 4 13z" />
        <path class="c-mark" d="M68 52q3 3 6 0m5 0q3 3 6 0" />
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

export function Heart() {
  return (
    <svg class="cat-heart" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M6 10.5C1.5 7.2 1 4.4 2.6 3c1.4-1.1 2.8-.5 3.4.7.6-1.2 2-1.8 3.4-.7C11 4.4 10.5 7.2 6 10.5z" />
    </svg>
  );
}

export function Bowl() {
  return (
    <svg class="cat-bowl" viewBox="0 0 40 24" aria-hidden="true" focusable="false">
      <path class="c-fill" d="M3 8h34c0 9-6 14-17 14S3 17 3 8z" />
      <path class="c-food" d="M8 8q4-6 8 0t8 0 8 0z" />
    </svg>
  );
}

export function Box() {
  return (
    <svg class="cat-box" viewBox="0 0 100 60" aria-hidden="true" focusable="false">
      <path class="c-box-front" d="M6 8h88l-4 50H10z" />
      <path class="c-box-flap" d="M6 8L0 2h30l6 6zM94 8l6-6H70l-6 6z" />
      <path class="c-box-tape" d="M44 8h12v14H44z" />
    </svg>
  );
}
