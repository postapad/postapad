// The realistic cat: a semi-realistic illustration in inline SVG (side view, facing right; the wrapper flips it).
// Poses are switched in cat-real.css by the data-pose attribute of the wrapper. Colours come from the coat
// palette (CSS variables on the floor), shading from shared gradients in <RealisticDefs/>, so the markup is static.
import "./cat-real.css";

/** Shared gradients, clip paths and repeated shapes. Rendered once per floor; every cat references them by id. */
export function RealisticDefs() {
  return (
    <svg class="cat-defs" width="0" height="0" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="r-shade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#000" stop-opacity=".34" />
          <stop offset=".45" stop-color="#000" stop-opacity="0" />
          <stop offset=".72" stop-color="#fff" stop-opacity="0" />
          <stop offset="1" stop-color="#fff" stop-opacity=".26" />
        </linearGradient>
        <radialGradient id="r-vol" cx=".4" cy=".32" r=".75">
          <stop offset="0" stop-color="#fff" stop-opacity=".24" />
          <stop offset=".55" stop-color="#000" stop-opacity="0" />
          <stop offset="1" stop-color="#000" stop-opacity=".3" />
        </radialGradient>
        <linearGradient id="r-limb" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stop-color="#fff" stop-opacity=".14" />
          <stop offset="1" stop-color="#000" stop-opacity=".18" />
        </linearGradient>
        <radialGradient id="r-soft" cx=".4" cy=".3" r=".8">
          <stop offset="0" stop-color="#fff" stop-opacity=".2" />
          <stop offset="1" stop-color="#fff" stop-opacity="0" />
        </radialGradient>
        <radialGradient id="r-neckg">
          <stop offset="0" class="r-st-base" stop-opacity="1" />
          <stop offset=".78" class="r-st-base" stop-opacity="1" />
          <stop offset="1" class="r-st-base" stop-opacity="0" />
        </radialGradient>
        <radialGradient id="r-light">
          <stop offset="0" class="r-st-light" stop-opacity=".95" />
          <stop offset=".65" class="r-st-light" stop-opacity=".55" />
          <stop offset="1" class="r-st-light" stop-opacity="0" />
        </radialGradient>
        <radialGradient id="r-eye" cx=".5" cy=".4" r=".65">
          <stop offset="0" stop-color="#fff" stop-opacity=".5" />
          <stop offset="1" stop-color="#000" stop-opacity=".4" />
        </radialGradient>
        <radialGradient id="r-ground">
          <stop offset="0" stop-color="#000" stop-opacity=".4" />
          <stop offset=".6" stop-color="#000" stop-opacity=".16" />
          <stop offset="1" stop-color="#000" stop-opacity="0" />
        </radialGradient>
        <linearGradient id="r-hat" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stop-color="#e0383e" />
          <stop offset="1" stop-color="#a81c22" />
        </linearGradient>
        <path
          id="r-body"
          d="M19 33C17 25 26 21.5 38 23C48 24.2 56 23.6 64 22.6C72 22 78 28 77 37C76 43.5 71 47.5 66 47.5C58 47.5 52 42 46 42C40 42 34 49 27 49C20 48.6 20 39 19 33Z"
        />
        <path
          id="r-torso"
          d="M66 22C54 24 38 28 27 38C18 46 14 56 17 63C18 64.5 22 64.8 30 64.8L58 64.8C66 64.8 71 63 72 58C73.5 48 74 34 70 24Z"
        />
        <path
          id="r-loaf"
          d="M12 60C10 47 24 38 44 38C62 38 78 46 80 58C80.5 63 78 65 72 65L20 65C14 65 12 63 12 60Z"
        />
        <path
          id="r-tailshape"
          d="M21 33C12 33 5 27 5 17C5 11 9 8 12 9.5C10.5 11 9.5 13.5 10 17C11 23 16 27 22 28.5Z"
        />
        <path
          id="r-hindleg-p"
          d="M-6.4 38C-8 44 -8.4 49 -6.2 52.4C-4.6 55 -3.4 57.6 -3.2 60.4C-4 62.4 -3.8 64 -2 64.5L4.8 64.5C6.4 63.2 5.6 61 3.2 60.2C3 57.4 3.6 55 4 52.2C5.6 47.6 6.8 43 6.4 38C6.4 33.5 -6.4 33.5 -6.4 38Z"
        />
        <g id="r-uplimb">
          <path d="M-4.800 0C-4.600 -6 -3.200 -11 -2.600 -15C-4.800 -17 -5.600 -20.600 -3.900 -23.400C-2 -26.200 2.300 -26.400 4 -23.700C5.400 -21 4.400 -18 2.700 -16C3.100 -11 4.400 -6 5 0Z" />
          <ellipse class="r-pad" cx="0" cy="-21.800" rx="2.100" ry="1.600" />
          <path class="r-toes" d="M-2 -25.500v1.700M0 -26v1.700M2 -25.500v1.700" />
        </g>
        <g id="r-hindleg">
          <use href="#r-hindleg-p" />
          <path class="r-toes" d="M0 62.6v1.8M2.4 62.8v1.7M4.6 62.4v1.6" />
        </g>
        <path
          id="r-foreleg-p"
          d="M-4.8 38C-5 46 -3.6 52 -2.8 57C-3.8 59.6 -4.2 62 -3.2 63.8C-1.6 65 3.8 65 5.6 63.6C6.2 61.6 5 59.6 3 57.4C3.8 52 5 46 4.8 38C4.8 34 -4.8 34 -4.8 38Z"
        />
        <g id="r-foreleg">
          <use href="#r-foreleg-p" />
          <path class="r-toes" d="M-0.6 62.8v1.8M1.8 63v1.7M4 62.8v1.5" />
        </g>
        <linearGradient id="r-fadeg" gradientUnits="userSpaceOnUse" x1="0" y1="38" x2="0" y2="47">
          <stop offset="0" stop-color="#fff" stop-opacity="0" />
          <stop offset="1" stop-color="#fff" />
        </linearGradient>
        <mask id="r-fade" maskUnits="userSpaceOnUse" x="-12" y="30" width="24" height="40">
          <rect x="-12" y="30" width="24" height="40" fill="url(#r-fadeg)" />
        </mask>
        <clipPath id="r-clip-body">
          <use href="#r-body" />
        </clipPath>
        <clipPath id="r-clip-torso">
          <use href="#r-torso" />
        </clipPath>
        <clipPath id="r-clip-loaf">
          <use href="#r-loaf" />
        </clipPath>
        <clipPath id="r-clip-tail">
          <use href="#r-tailshape" />
        </clipPath>
        <clipPath id="r-clip-head">
          <path d="M72.5 23C72.5 16.5 77 14.5 82.5 14.5C88 14.5 92.5 17 92.5 23C92.5 28 89 31.5 82.5 31.5C76 31.5 72.5 28 72.5 23Z" />
        </clipPath>
        <g id="r-stripes-a">
          <path d="M24 22q4 9 2 19M30 22q4 9 3 20M37 22q4 9 3 22M44 22q4 9 3 22M51 22q4 9 3 22M58 22q4 9 3 20M65 22q3 8 3 17" />
          <path d="M14 36q9-5 18 1M16 41q8-3 16 0" />
        </g>
        <g id="r-stripes-b">
          <path d="M24 34q8 5 10 14M30 28q8 5 11 14M38 24q8 4 12 12M48 22q7 3 11 10M56 20q7 2 10 8" />
          <path d="M14 56q9-4 18 0M16 61q8-3 16 0" />
        </g>
        <g id="r-stripes-c">
          <path d="M22 38q4 7 3 14M30 38q4 7 3 14M38 37q4 8 3 16M46 37q4 8 3 16M54 38q4 8 3 14M62 40q3 7 3 12" />
          <path d="M14 56q9-4 18 0" />
        </g>
        <g id="r-patches">
          <path class="r-p1" d="M14 20C28 18 40 24 38 40C36 52 22 52 12 44Z" />
          <path class="r-p2" d="M52 18C64 16 80 22 78 34C76 44 60 40 52 34Z" />
          <path class="r-p1" d="M44 52C54 46 66 52 64 66L40 66Z" />
        </g>
      </defs>
    </svg>
  );
}

/** A cardboard box for the realistic style: open flaps, tape, a dark inside edge at the rim. */
export function RealBox() {
  return (
    <svg class="cat-box" viewBox="0 0 100 32" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="r-card" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#c99a62" />
          <stop offset="1" stop-color="#a97a46" />
        </linearGradient>
        <linearGradient id="r-flap" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#dcb27e" />
          <stop offset="1" stop-color="#b98a52" />
        </linearGradient>
      </defs>
      <path d="M6 5h88l-1 3H7z" fill="#5d4224" />
      <path
        d="M7 5L-2 -2L8 -3L17 5zM93 5L102 -2L92 -3L83 5z"
        fill="url(#r-flap)"
        stroke="#7d5a31"
        stroke-width=".8"
        stroke-linejoin="round"
      />
      <path
        d="M6 7h88l-3.6 24H9.6z"
        fill="url(#r-card)"
        stroke="#7d5a31"
        stroke-width=".8"
        stroke-linejoin="round"
      />
      <path d="M6 7h88l-.3 2.6H6.3z" fill="#fff" fill-opacity=".16" />
      <path d="M44 7h12v10H44z" fill="#e8d9b4" fill-opacity=".9" />
      <path
        d="M12 16q38 4 76 0M13 24q37 4 74 0"
        fill="none"
        stroke="#7d5a31"
        stroke-opacity=".25"
        stroke-width=".8"
      />
      <path d="M9.6 31L6 7" fill="none" stroke="#000" stroke-opacity=".18" stroke-width="1.4" />
    </svg>
  );
}

export function RealisticCat({ hat }: { hat: boolean }) {
  return (
    <svg class="cat-art cat-real" viewBox="0 0 100 70" aria-hidden="true" focusable="false">
      <ellipse class="r-ground" cx="48" cy="65" rx="40" ry="3.6" fill="url(#r-ground)" />
      <g class="r-all">
        <g class="r-skel">
          <g class="r-neckpos">
            <path class="r-coat" d="M80 22C76 24 70 28 66 34L64 46C72 44 80 38 84 31Z" />
            <path d="M80 22C76 24 70 28 66 34L64 46C72 44 80 38 84 31Z" fill="url(#r-limb)" />
          </g>
          <g class="r-tailpos">
            <g class="r-tail">
              <use href="#r-tailshape" class="r-coat r-sh" />
              <g clip-path="url(#r-clip-tail)">
                <path class="r-rings" d="M5 14l7 2M5.4 19l8 1.4M7.6 24l9 .6M12 28l9-.4" />
              </g>
              <use href="#r-tailshape" class="r-shade" fill="url(#r-limb)" />
            </g>
          </g>

          <g class="r-stand">
            <g transform="translate(34 0)">
              <use href="#r-hindleg" class="r-leg r-b2 r-coat r-far r-sh" />
            </g>
            <g transform="translate(60 0)">
              <use href="#r-foreleg" class="r-leg r-f2 r-coat r-far r-sh" />
            </g>
            <g class="r-trunk">
              <use href="#r-body" class="r-coat r-sh" />
              <g clip-path="url(#r-clip-body)">
                <use href="#r-patches" class="r-patch" />
                <use href="#r-stripes-a" class="r-stripes" />
                <ellipse class="r-belly" cx="46" cy="46" rx="26" ry="5" fill="url(#r-light)" />
                <ellipse class="r-belly" cx="74" cy="38" rx="6" ry="10" fill="url(#r-light)" />
                <use href="#r-body" fill="url(#r-shade)" />
                <path class="r-sheen" d="M24 23.4C36 22.6 54 24.4 66 22.8" />
              </g>
            </g>
            <g transform="translate(27 0)" mask="url(#r-fade)">
              <use href="#r-hindleg" class="r-leg r-b1 r-coat r-sh" />
              <use href="#r-hindleg-p" class="r-leg-shade r-b1" fill="url(#r-limb)" />
            </g>
            <ellipse class="r-trunk" cx="27" cy="37" rx="10.5" ry="10" fill="url(#r-soft)" />
            <path class="r-contour r-trunk" d="M35 30C39 36 38 43 32 47" />
            <g transform="translate(65 0)" mask="url(#r-fade)">
              <use href="#r-foreleg" class="r-leg r-f1 r-coat r-sh" />
              <use href="#r-foreleg-p" class="r-leg-shade r-f1" fill="url(#r-limb)" />
            </g>
            <ellipse class="r-trunk" cx="66" cy="35" rx="8" ry="9.5" fill="url(#r-soft)" />
            <path class="r-contour r-trunk" d="M59 29C57 36 59 42 64 45" />
          </g>

          <g class="r-sit">
            <use href="#r-torso" class="r-coat r-sh" />
            <g clip-path="url(#r-clip-torso)">
              <use href="#r-patches" class="r-patch r-patch-sit" />
              <use href="#r-stripes-b" class="r-stripes" />
              <ellipse class="r-belly" cx="69" cy="46" rx="6" ry="16" fill="url(#r-light)" />
              <use href="#r-torso" fill="url(#r-shade)" />
              <path class="r-sheen" d="M64 22C50 25 36 31 27 39" />
            </g>
            <g transform="translate(61 0)" mask="url(#r-fade)">
              <use href="#r-foreleg" class="r-leg r-sf2 r-coat r-far r-sh" />
            </g>
            <g class="r-thigh">
              <ellipse class="r-coat" cx="32" cy="52" rx="15" ry="12.5" />
              <ellipse cx="32" cy="52" rx="15" ry="12.5" fill="url(#r-soft)" />
              <path class="r-contour" d="M42 42C48 49 47 58 40 63" />
              <path
                class="r-coat r-sh"
                d="M38 62C43 60.4 50 60.6 54.6 62.6C56.2 63.6 55.6 65 53.6 65L38 65Z"
              />
              <path class="r-toes" d="M50 63.2v1.4M52.4 63.2v1.4M54.6 63.4v1.2" />
            </g>
            <path class="r-fur" d="M18 50l-2.6.6M19 57l-2.4 1M44 30l1.4-1.6M54 26.6l1.4-1.4" />
            <g transform="translate(67 0)" mask="url(#r-fade)">
              <use href="#r-foreleg" class="r-leg r-sf1 r-coat r-sh" />
              <use href="#r-foreleg-p" class="r-leg-shade r-sf1" fill="url(#r-limb)" />
            </g>
          </g>

          <g class="r-lie">
            <use href="#r-loaf" class="r-coat r-sh" />
            <g clip-path="url(#r-clip-loaf)">
              <use href="#r-patches" class="r-patch" />
              <use href="#r-stripes-c" class="r-stripes" />
              <ellipse class="r-belly" cx="46" cy="65" rx="34" ry="6" fill="url(#r-light)" />
              <use href="#r-loaf" fill="url(#r-shade)" />
              <path class="r-sheen" d="M22 44C34 38 56 38 70 44" />
            </g>
            <ellipse cx="28" cy="54" rx="14" ry="10" fill="url(#r-soft)" />
            <path class="r-contour" d="M38 46C43 51 42 59 36 63" />
            <path class="r-fur" d="M13 52l-2.4.6M44 38.4l.4-2M58 39l.8-1.8" />
            <ellipse class="r-coat r-sh" cx="82" cy="62" rx="7" ry="3.6" />
            <path class="r-toes" d="M80 63.4v1.2M82.4 63.6v1.2M84.8 63.4v1.2" />
            <g class="r-flopx">
              <g class="r-up r-far">
                <use href="#r-uplimb" transform="translate(24 44) rotate(-12)" />
                <use href="#r-uplimb" transform="translate(56 44) rotate(-4) scale(.86)" />
              </g>
              <ellipse
                class="r-belly r-bellyup"
                cx="46"
                cy="49"
                rx="31"
                ry="8.400"
                fill="url(#r-light)"
              />
              <path
                class="r-fur"
                d="M28 48l-1.600 1.800M36 51l-1 2M46 52.600l0 2.200M57 51.400l1.200 2M65 48.600l1.600 1.600"
              />
              <path class="r-contour" d="M24 44C34 41 58 41 68 44" />
              <g class="r-up">
                <use href="#r-uplimb" transform="translate(34 44) rotate(14)" />
                <use href="#r-uplimb" transform="translate(66 44) rotate(18) scale(.86)" />
              </g>
            </g>
          </g>

          <g class="r-headpos">
            <g class="r-head">
              <g class="r-ear r-ear1">
                <path
                  class="r-coat r-sh"
                  d="M73.4 20.5C73 14 73.6 9.5 74.8 7.2C77.4 9 80.2 12 82.2 15.2Z"
                />
                <path
                  class="r-inner"
                  d="M75.2 17.4C75 14 75.4 11.6 76 10.4C77.6 11.8 79 13.4 80 15.4Z"
                />
                <path class="r-tuft" d="M75.8 16.2l.6-3.6M77.4 16.6l1-3" />
              </g>
              <g class="r-ear r-ear2">
                <path
                  class="r-coat r-sh"
                  d="M91.6 20.5C92 14 91.4 9.5 90.2 7.2C87.6 9 85 11.5 83 14.5Z"
                />
                <path
                  class="r-inner"
                  d="M89.8 17.4C90 14 89.6 11.6 89 10.4C87.4 11.8 86.2 13.2 85.2 15Z"
                />
                <path class="r-tuft" d="M89.2 16.2l-.6-3.6M87.6 16.6l-1-3" />
              </g>
              <path
                class="r-coat r-sh"
                d="M72.5 23C72.5 16.5 77 14.5 82.5 14.5C88 14.5 92.5 17 92.5 23C92.5 28 89 31.5 82.5 31.5C76 31.5 72.5 28 72.5 23Z"
              />
              <g clip-path="url(#r-clip-head)">
                <ellipse class="r-p1 r-patch" cx="76" cy="18" rx="6" ry="5" />
                <path
                  class="r-stripes r-headstripes"
                  d="M80 15v4M82.6 14.6v5M85.2 15v4M73 24l4 .6M73.4 27l4-.4M92 24l-4 .6M91.6 27l-4-.4"
                />
                <ellipse cx="82.5" cy="22.5" rx="10" ry="9" fill="url(#r-vol)" />
                <ellipse class="r-belly" cx="83" cy="28" rx="6.4" ry="4.6" fill="url(#r-light)" />
              </g>
              <g class="r-eyes">
                <g transform="translate(78.2 22.2) rotate(8)">
                  <path class="r-iris" d="M-3.6 0C-1.8-2.6 1.8-2.6 3.6 0C1.8 2.4-1.8 2.4-3.6 0Z" />
                  <path
                    d="M-3.6 0C-1.8-2.6 1.8-2.6 3.6 0C1.8 2.4-1.8 2.4-3.6 0Z"
                    fill="url(#r-eye)"
                  />
                  <ellipse class="r-pupil" cx="0" cy="0" rx=".9" ry="2.1" />
                  <circle cx="-1" cy="-.9" r=".55" fill="#fff" fill-opacity=".85" />
                  <path class="r-lid" d="M-3.8 .1C-1.8-2.8 1.8-2.8 3.8 .1" />
                </g>
                <g transform="translate(87.2 22.2) rotate(-8)">
                  <path class="r-iris" d="M-3.6 0C-1.8-2.6 1.8-2.6 3.6 0C1.8 2.4-1.8 2.4-3.6 0Z" />
                  <path
                    d="M-3.6 0C-1.8-2.6 1.8-2.6 3.6 0C1.8 2.4-1.8 2.4-3.6 0Z"
                    fill="url(#r-eye)"
                  />
                  <ellipse class="r-pupil" cx="0" cy="0" rx=".9" ry="2.1" />
                  <circle cx="-1" cy="-.9" r=".55" fill="#fff" fill-opacity=".85" />
                  <path class="r-lid" d="M-3.8 .1C-1.8-2.8 1.8-2.8 3.8 .1" />
                </g>
              </g>
              <path class="r-shut" d="M75.4 22.6q2.8 2.2 5.6 0M84.4 22.6q2.8 2.2 5.6 0" />
              <path class="r-nose" d="M81.2 25.6h3.4l-1.7 2.1z" />
              <path
                class="r-mouth"
                d="M82.9 27.6v1.2M82.9 28.8q-1.6 1.6-3.2.8M82.9 28.8q1.6 1.6 3.2.8"
              />
              <path
                class="r-tongue"
                d="M82.9 28.800c-.2 2.200.4 3.600 1.800 3.600c1.400-.2 1.400-2 .6-3.800z"
              />
              <g class="r-yawn">
                <ellipse cx="82.9" cy="30.4" rx="3.2" ry="3" fill="#5a1f2c" />
                <ellipse cx="82.9" cy="31.6" rx="2" ry="1.2" fill="#d9707f" />
              </g>
              <path
                class="r-whisk"
                d="M86.8 28l9.4-2.4M87 29l9.8.8M86.6 30l8.4 3.2M79 28l-9.4-2.4M78.8 29l-9.8.8M79.2 30l-8.4 3.2"
              />
              {hat && (
                <g class="r-hat">
                  <path d="M76 15.4C78 3 88 1 96 6L90.6 15.6Z" fill="url(#r-hat)" />
                  <path
                    d="M74.4 15.8C81 19.6 90 19 92.4 14.4L91.4 11.4C88 15.4 80 15.6 75.4 12.6Z"
                    fill="#f5f2ea"
                  />
                  <circle cx="96" cy="6" r="2.7" fill="#f5f2ea" />
                </g>
              )}
            </g>
          </g>
        </g>

        <text class="r-z r-z1" x="84" y="30">
          z
        </text>
        <text class="r-z r-z2" x="92" y="20">
          z
        </text>
      </g>
    </svg>
  );
}
