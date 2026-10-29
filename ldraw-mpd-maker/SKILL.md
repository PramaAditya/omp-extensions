---
name: ldraw-mpd-maker
description: Build 100% offline-ready LDraw Multi-Part Document (.mpd) 3D models step-by-step from LEGO WeDo 2.0 (45300) instruction page images using the ldraw-mpd-maker OMP extension tools.
---

# ldraw-mpd-maker

Use this skill whenever the user asks to generate, reconstruct, verify, or pack an LDraw `.ldr` or `.mpd` 3D LEGO model from step-by-step instruction images (such as LEGO Education WeDo 2.0 Set `45300-1`).

---

## 1. Mounted OMP Extension Tools (`~/.omp/agent/extensions/ldraw-mpd-maker/`)

Execute these tools via `write` to `xd://<tool_name>` (or directly if mounted as first-class tools):

| Tool Name | Purpose | When to Use |
| :--- | :--- | :--- |
| `ldraw_lookup_part` | Search the 104-part WeDo 2.0 (`45300-1`) catalog by `query`, `colour`, or `category`. Returns exact `.dat` filename, `ldrawColorCode`, LDU `bbox`, and `studs` / `holes` coordinates. | At the start of a step when identifying parts inside the blue BOM callout box. |
| `ldraw_inspect_part` | Render a single `.dat` part at a given `colorCode` and 3×3 `matrix` with `+X` (Red), `-Y Up` (Green), and `+Z` (Blue) axis arrows, plus its transformed LDU `worldBBoxAtOrigin`. | Whenever placing an asymmetric part (slopes, brackets, L-beams, gearbox, Smart Hub, motor, sensors, bevel gears) to confirm its exact local origin and orientation before placing it. |
| `ldraw_verify_step` | **Independent `gemini-4-argon` Vision Judge.** Renders `stepNumber` and compares it against `instructionImagePath`. Returns **compact JSON text only (0 images)** on `PASS`, or **detailed LDU discrepancy diagnosis + Side-by-Side PNG image** on `FAIL`. | **MANDATORY after every single step** (`Step 1`, `Step 2`, ..., `Step N`). Never advance to Step `N+1` until Step `N` returns `"status": "PASS"`. |
| `ldraw_render_step` | Render a specific `stepNumber` (with optional `instructionImagePath` side-by-side stitching and `showAxes` gizmo) and return the PNG directly to the current session. | When visually debugging a tricky placement or inspecting axis arrows on the assembly. |
| `ldraw_pack_mpd` | Bundle the `.ldr` / `.mpd` file with `LDConfig.ldr` (`0 !COLOUR`) and recursively inline all `.dat`, `parts/s/*.dat`, `p/*.dat`, and `p/48/*.dat` files from `D:/Studio 2.0/ldraw/`. | After all building steps have passed verification, to produce the final self-contained `.mpd` file for `RekaStudio` (`LDrawStepViewer.tsx`). |

---

## 2. End-to-End Step-by-Step Workflow

```mermaid
flowchart TD
    A[Read Cover Page e.g. page_1.png] --> B[Initialize .ldr File with Step 1]
    B --> C[Read Instruction Image for Step N]
    C --> D[Call ldraw_lookup_part / ldraw_inspect_part for New Parts in Blue Callout Box]
    D --> E{Is Step N a Separate Sub-Build?}
    E -- No: Main Build --> F[Append Type-1 Lines to Current Step in main.ldr]
    E -- Yes: Isolated Sub-Build --> G[Append Type-1 Lines to 0 FILE submodel.ldr]
    F --> H[Call ldraw_verify_step for Step N]
    G --> H
    H --> I{Verdict == PASS?}
    I -- FAIL: Read Discrepancies & Side-by-Side Image --> J[Adjust x, y, z LDU or 3x3 Matrix on Step N]
    J --> H
    I -- PASS: Zero Image Context Bloat --> K{More Steps Remaining?}
    K -- Yes --> L[Add 0 STEP & Advance to Step N+1]
    L --> C
    K -- No --> M[Call ldraw_pack_mpd to Bundle 100% Offline .mpd]
```

### Critical Golden Rule: NEVER Batch Multiple Unverified Steps
* **NEVER** write Steps `1..7` in one shot without verifying each step individually.
* A `1-stud` (`20 LDU`) error in an early step (e.g., placing a brick on Stud 5 instead of Stud 6) will cascade and misalign every subsequent part attached to it.
* Always follow the strict loop: **Write Step $N$ $\rightarrow$ `ldraw_verify_step(stepNumber = N)` $\rightarrow$ Fix if `FAIL` $\rightarrow$ Proceed to Step $N+1$ only after `PASS`.**

---

## 3. LDraw Coordinate System, Units (LDU), and Camera Conventions

### A. LDraw Units (LDU) & Axes
* **1 Stud Width / Spacing (X or Z):** `20 LDU` (Half-stud offset = `10 LDU`).
* **1 Plate Height (Y):** `8 LDU`.
* **1 Standard Brick Height (Y):** `24 LDU` (`= 3 plates`).
* **Vertical Axis (`-Y` is UP):**
  * LDraw uses a right-handed coordinate system where **`-Y` points UP** and **`+Y` points DOWN**.
  * Stacking a brick (`24 LDU` tall) on top of a plate whose top surface is at `y = 0` places the brick at `y = -24`. Stacking another brick on top of that places it at `y = -48`, then `y = -72`, etc.
* **Default WeDo 2.0 Instruction Camera (`yawDeg = -35`, `pitchDeg = 30`):**
  * **`+X` (Red Axis):** Points **Down-Right** along the primary length of the model.
  * **`-X`:** Points **Up-Left**.
  * **`+Z` (Blue Axis):** Points **Up-Right** (towards the back-right).
  * **`-Z`:** Points **Down-Left** (towards the front-left).

### B. Standard LDraw Type-1 Line Format
```text
1 <colorCode> <x> <y> <z> <a> <b> <c> <d> <e> <f> <g> <h> <i> <partFile.dat>
```

### C. Common 3×3 Rotation Matrices (`a b c d e f g h i`)

| Orientation Description | 3×3 Matrix String (`a b c d e f g h i`) | Notes |
| :--- | :--- | :--- |
| **Identity (`0°` Yaw around Y)** | `1 0 0 0 1 0 0 0 1` | Part length along `X`, width along `Z`, upright. |
| **`+90°` Yaw around Y** | `0 0 1 0 1 0 -1 0 0` | Rotates `+X` to `-Z` and `+Z` to `+X` (e.g. rotating a `1x4` brick to span across `Z`, or pointing a `4286.dat` slope towards `-X`). |
| **`180°` Yaw around Y** | `-1 0 0 0 1 0 0 0 -1` | Flips `+X` to `-X` and `+Z` to `-Z`. |
| **`-90°` (`270°`) Yaw around Y** | `0 0 -1 0 1 0 1 0 0` | Rotates `+X` to `+Z` and `+Z` to `-X` (e.g. WeDo 2.0 Smart Hub `19071c01.dat` with green button at `+X` and ports at `-X`). |
| **Axle / Pin / Gear along `X` axis** | `0 1 0 1 0 0 0 0 -1` or `0 0 1 0 1 0 -1 0 0` | Check default axis of the specific `.dat` via `ldraw_inspect_part` first! |
| **Axle / Gear along `Z` axis (Front-Back)** | `1 0 0 0 0 -1 0 1 0` | Used when an axle (`3706.dat`, `4519.dat`), bush (`32123b.dat`), or gear (`32905.dat`, `32269.dat`, `4185.dat`) runs horizontally from front (`-Z`) to back (`+Z`). |
| **Vertical Axle along `Y` axis (Up-Down)** | `1 0 0 0 1 0 0 0 1` or `0 -1 0 1 0 0 0 0 1` | Used for vertical turntable/rotor shafts (`4519.dat`). Always check with `ldraw_inspect_part`. |

---

## 4. Sub-Build Isolation Pattern (`0 FILE <submodel>.ldr` + `step_join.dat`)

Many LEGO instruction booklets temporarily hide the main chassis for several steps while building a separate sub-assembly (for example, `31_Revolve` Steps 8–10 build the worm-gearbox in isolation, and Step 11 attaches that completed gearbox onto the main chassis).

Both `ldraw_verify_step` / `ldraw_render_step` and `RekaStudio`'s `LDrawStepViewer.tsx` natively support **Sub-Build Focus Mode** when structured using `0 FILE <submodel>.ldr` + `step_join.dat`:

```ldraw
0 FILE main.ldr
0 Name: main.ldr
0 !LDRAW_ORG Model

0 // Steps 1..7: Main chassis assembly
1 191 -100 0 -30 0 0 1 0 1 0 -1 0 0 3709b.dat
...
0 STEP

0 // Steps 8..10: Reference `gearbox_sub.ldr` at its final attachment pose on `main.ldr`.
0 // While global stepNumber is 8, 9, or 10 (inside `gearbox_sub.ldr`), `main.ldr` is
0 // AUTOMATICALLY HIDDEN and the camera zooms into `gearbox_sub.ldr` in isolation!
1 16 -20 -88 -30 0 0 1 0 1 0 -1 0 0 gearbox_sub.ldr
0 STEP

0 // Step 11: Incorporation step (shows `main.ldr` + `gearbox_sub.ldr` attached together!)
1 16 0 0 0 1 0 0 0 1 0 0 0 1 step_join.dat
0 STEP

0 // Step 12+: Continue adding parts onto `main.ldr`

0 FILE gearbox_sub.ldr
0 Name: gearbox_sub.ldr
0 !LDRAW_ORG Model
0 // Global Step 8 (Sub-build Step 1)
1 47 0 0 0 0 0 1 0 1 0 -1 0 0 6588.dat
1 71 0 18 -20 1 0 0 0 0 -1 0 1 0 32905.dat
0 STEP
0 // Global Step 9 (Sub-build Step 2)
1 0 0 18 -30 1 0 0 0 0 -1 0 1 0 3706.dat
1 14 0 18 25 1 0 0 0 0 -1 0 1 0 32123b.dat
0 STEP
0 // Global Step 10 (Sub-build Step 3)
1 14 0 18 -25 1 0 0 0 0 -1 0 1 0 32123b.dat
```

### How `step_join.dat` Works:
1. While `stepNumber` is `8`, `9`, or `10`, all active parts belong to `gearbox_sub.ldr`, so **Sub-Build Focus Mode** hides `main.ldr` and renders only `gearbox_sub.ldr` around its local origin `(0, 0, 0)`.
2. On `stepNumber = 11`, `1 16 0 0 0 1 0 0 0 1 0 0 0 1 step_join.dat` belongs to `main.ldr`, which switches **Sub-Build Focus Mode** back to `main.ldr` and renders the entire main build with `gearbox_sub.ldr` attached at `(-20, -88, -30)`.
3. When you run `ldraw_pack_mpd`, `step_join.dat` is automatically embedded as an empty `0 !LDRAW_ORG Part` block so `Three.js LDrawLoader` preserves the exact step count offline.

---

## 5. Quick Reference: Key LEGO WeDo 2.0 (`45300-1`) Parts & LDraw Color Codes

### A. LDraw Color Codes in Set `45300-1`

| Brickset Colour Name | LDraw Color Code | LDraw Color Name | Hex RGB |
| :--- | :---: | :--- | :---: |
| Black | `0` | `Black` | `#1B2A34` |
| Bright Red | `4` | `Red` | `#B40000` |
| Bright Green | `10` | `Bright_Green` | `#58AB41` |
| Bright Yellow | `14` | `Yellow` | `#FAC80A` |
| White | `15` | `White` | `#F4F4F4` |
| Brick Yellow (Tan) | `19` | `Tan` | `#B0A06F` |
| Bright Orange | `25` | `Orange` | `#D67923` |
| Bright Yellowish Green | `27` | `Lime` | `#A5CA18` |
| Transparent Green | `34` | `Trans_Green` | `#237841` |
| Transparent Red | `36` | `Trans_Red` | `#C91A09` |
| Transparent Light Blue | `43` | `Trans_Light_Blue` | `#AEE9EF` |
| Transparent Yellow | `46` | `Trans_Yellow` | `#F5CD2F` |
| Transparent (Clear) | `47` | `Trans_Clear` | `#FCFCFC` |
| Medium Stone Grey | `71` | `Light_Bluish_Grey` | `#969696` |
| Dark Stone Grey | `72` | `Dark_Bluish_Grey` | `#646464` |
| Flame Yellowish Orange | `191` | `Bright_Light_Orange` | `#FCAC00` |
| Medium Azur | `322` | `Medium_Azure` | `#68C3E2` |

### B. Frequently Used Set `45300-1` Electronics & Technic Parts

| Part Description | `.dat` File | Default Color Code | Local Origin & Notes |
| :--- | :--- | :---: | :--- |
| WeDo 2.0 Smart Hub + Battery Box | `19071c01.dat` | `71` | Top is White (`15`), bottom battery box inherits `71` (`Light_Bluish_Grey`). `bbox`: `X[-60..60]`, `Y[-4..72]`, `Z[-80..80]`. |
| WeDo 2.0 Medium Motor | `21980.dat` / `21980c01.dat` | `15` | `21980c01.dat` includes the coiled cable + plug. |
| WeDo 2.0 Tilt Sensor | `20841.dat` / `20841c01.dat` | `15` | `20841c01.dat` includes the coiled cable + plug. |
| WeDo 2.0 Motion/Distance Sensor | `20844.dat` / `20844c01.dat` | `15` | `20844c01.dat` includes the coiled cable + plug. |
| Transparent Worm Gear Block | `6588.dat` | `47` | `2x4` stud footprint, `80 LDU` tall (`Y[-40..40]`). |
| Worm Gear (2 Module) | `32905.dat` | `71` | Fits inside `6588.dat`. |
| Technic Wedge Belt Wheel (Pulley) | `4185.dat` | `43` | `Trans_Light_Blue` pulley wheel. |
| Gear 20 Tooth Double Bevel | `32269.dat` | `0` | Black 20-tooth bevel gear (`18575` mold). |
| Gear 20 Tooth Single Bevel | `32198a.dat` | `19` | **QUIRK:** Bevel teeth are on `local -Z` (`Z[-7..0]`), flat back collar is on `local +Z` (`Z[0..3]`). To face teeth toward `+X`, use `0 0 -1 0 1 0 1 0 0`! |
| Gear 12 Tooth Double Bevel | `32270.dat` | `0` | Black 12-tooth bevel gear. |
| Gear 24 Tooth Spur | `3648b.dat` | `72` | Dark Bluish Grey 24-tooth gear (`24505` mold). |
| Gear 8 Tooth | `10928.dat` | `72` | Dark Bluish Grey 8-tooth gear. |
| Round Brick 2×2 with Axle Hole | `6143.dat` | `43` | `Trans_Light_Blue` (`39223` mold). |
| Round Plate 4×4 with Snap | `60474.dat` | `322` | `Medium_Azure` turntable plate (`Y[0..8]`). |
| Technic Brick 1×2 with Axlehole | `32064a.dat` | `72` | `Dark_Bluish_Grey` (`31493` mold). |
| Technic Brick 1×2 with Pin Hole | `3700.dat` | `27` | `Lime` 1×2 brick with hole. |
| Technic Brick 1×12 with Holes | `3895.dat` | `27` | `Lime` (`X[-120..120]`, `Y[-4..24]`, `Z[-10..10]`). |
| Technic Plate 2×4 with 3 Holes | `3709b.dat` | `191` | `Bright_Light_Orange` (`X[-40..40]`, `Y[-4..8]`, `Z[-20..20]`). |
| Technic Plate 2×8 with 7 Holes | `3738.dat` | `10` | `Bright_Green` (`X[-80..80]`, `Y[-4..8]`, `Z[-20..20]`). |

---

## 6. Tethered WeDo 2.0 Electronics Rule (Motor, Tilt Sensor, Motion Sensor = 1 Atomic Step)

In official LEGO Education WeDo 2.0 instruction booklets, attaching a tethered electronic component (**Medium Motor `21980.dat`**, **Tilt Sensor `20841.dat`**, or **Motion Sensor `20844.dat`**) is often illustrated across **two consecutive booklet steps**:
1. One illustration showing the power plug (`u9219.dat`) being inserted into a Smart Hub port while the sensor/motor body floats nearby (or vice-versa).
2. The next illustration showing the sensor/motor body snapped onto its final studs on the LEGO model (without a new blue BOM callout box).

### Mandatory Rule for LDraw `.ldr` / `.mpd` Generation:
* **NEVER** split a tethered electronic part's cable/plug (`u9219.dat` + cable) and its body (`21980.dat`, `20841.dat`, or `20844.dat`) across two separate `0 STEP` blocks!
* Physically, the body, ribbon cable, and plug are **one inseparable hardware unit**. Splitting them causes a disembodied cable/plug to float in mid-air on the first step.
* **ALWAYS combine those two booklet pages into ONE atomic LDraw `0 STEP`**, placing the motor/sensor body at its final mounted stud coordinates (`21980.dat` / `20841.dat` / `20844.dat`), the plug (`u9219.dat`) inside the target Smart Hub I/O port, and the connecting ribbon cable (`<name>_cable.dat`) together in that single step, and verify it against the second (mounted) instruction page image.

---

## 7. Mechanical & Asymmetric Part Quirks (Must Check Before Placing)

### A. Single-Bevel Gear `32198a.dat` (Tan 20-Tooth Bevel Gear) Orientation
* **Local Geometry Quirk:** Unlike double-bevel gears (`32269.dat`, `32270.dat`) which are symmetric along `Z[-10..10]`, the Tan 20-Tooth Single-Bevel Gear (`32198a.dat`, mold `32198`) is **asymmetric**:
  * **`local -Z` (`Z = -7..0`)**: The **20 beveled gear teeth** (`toothb20.dat`).
  * **`local +Z` (`Z = 0..+3`)**: The **flat back disk and hub collar** (`3-16cylo.dat`).
* **Gear-to-Gear Meshing Rule:** The beveled tooth face (`local -Z`) **MUST** face the mating bevel gear (e.g., `32270.dat`), and the flat back collar (`local +Z`) **MUST** sit flush against the supporting Technic brick:
  * Teeth facing **`+X`** (collar against brick at `-X`): use matrix **`0 0 -1 0 1 0 1 0 0`** (and offset `x = brickFaceX + 3`, e.g., `x = -17` when brick inner face is at `x = -20`).
  * Teeth facing **`-X`** (collar against brick at `+X`): use matrix **`0 0 1 0 1 0 -1 0 0`** (and offset `x = brickFaceX - 3`).
  * **NEVER** place the flat back against the mating gear!

### B. Technic Angle Connector #3 (`157.5°`, `32016.dat`) & Off-Road Wheels (`55982.dat` + `56891.dat`)
* **Local Geometry of `32016.dat`:**
  * Central pin hole is at `(0, 0, 0)` with hole axis along `X[-10..10]`.
  * Straight axle socket extends along `local -Z` (`Z = -10..-30`, tip at `Z = -30`).
  * Angled (`22.5°` bend = `157.5°` supplement) axle socket extends along unit vector $\vec{u}_{\text{local}} = (0, -\sin 22.5^\circ, \cos 22.5^\circ) = (0, -0.38268, 0.92388)$ from `10 LDU` to `30 LDU`.
* **Seating Depth of `55982.dat` (Rim) + `56891.dat` (Balloon Tyre) on `32016.dat`:**
  * `55982.dat` and `56891.dat` share the **exact same origin and rotation matrix**.
  * `55982.dat` has its spoked inner hub on `local +Z` and its deep concave dish on `local -Z`.
  * Because `55982.dat`'s internal axle stopper is at `local Z = +12` while its outer rim/tyre extends to `local Z = +17.5`, pushing the wheel onto a `3M` axle (`4519.dat`) mounted in `32016.dat`'s angled arm seats the wheel center at **distance `36 LDU`** from `32016.dat`'s origin along the angled unit vector $\vec{u}$ (so the tyre's inner sidewall overlaps the neck of `32016.dat` up to `18.5 LDU` from the center pin hole).

### C. Red Insertion Arrows in Instruction Booklets (Additive Seated Rule)
* LEGO instruction pages frequently depict axles, bushes, pins, or bricks mid-slide with a red arrow pointing to their destination hole/stud.
* Because LDraw `.ldr` / `.mpd` is strictly additive (parts placed in Step $N$ cannot move in Step $N+1$), **always place the part at its fully seated final coordinate** (at the tip of the red arrow) on the step where it is introduced.
