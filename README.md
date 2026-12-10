# WME Reverse Segment

A [Waze Map Editor (WME)](https://www.waze.com/editor) userscript that reverses the A/B direction of a segment. The geometry is flipped and all direction-dependent attributes are swapped, so the road itself stays exactly the same.

## Installation

1. Install a userscript manager such as [Tampermonkey](https://www.tampermonkey.net/).
2. Install the script from [Greasy Fork](https://greasyfork.org/scripts/604901-wme-reverse-segment).
3. Open WME. The script loads automatically and requires [WazeWrap](https://greasyfork.org/scripts/24851-wazewrap).

## Usage

Select a single segment and click **Flip A/B** in the segment panel (below the level selection), or press **Alt+R**. The whole reverse is one undo step.

If the segment can't be reversed, the button is disabled and the reason is shown next to it. Pressing the shortcut shows the reason as a notification.

## What Is Kept

| Attribute                      | After reverse                                                             |
| ------------------------------ | ------------------------------------------------------------------------- |
| Direction (one-way)            | A→B becomes B→A and vice versa                                            |
| Speed limits                   | Forward and reverse values swapped                                        |
| Lanes and lane guidance        | Moved to the matching direction                                           |
| Allowed turns                  | Restored, including turn restrictions                                     |
| Turn guidance                  | TTS, road shields, exit signs, towards and visual instructions            |
| Traffic lights / speed cameras | Same position, flipped direction, including traffic light guidance        |
| House numbers                  | Navigation stop points stay on the same spot                              |
| Paths (far turns)              | Paths through, starting or ending at the segment, including lane guidance |
| Segment restrictions           | Direction (A→B / B→A) flipped, restrictions for both directions unchanged |

If anything could not be restored, a warning is shown so you can check the turns or undo.

## Limitations

A segment can't be reversed if it

- is part of a big junction,
- has closures, or is connected to a segment with closures,
- or one of the segments connected to it can't be fully edited by you (e.g. lock level).

## One-Way Layer

The layer **Reverse Segment** (layers menu, category **Scripts**) marks one-way segments in the visible area from zoom 16 on. The label sits where WME draws its small one-way arrow and shows the start of travel: **B →** for B→A segments, **A →** for A→B segments. This makes it easy to find segments that may be worth reversing.

In the script tab **Reverse** you choose which directions are marked (default: B→A only). When the layer is turned off, the script does not touch the map data.

## Keyboard Shortcut

| Default Key | Action                           | WME Shortcut Name                |
| ----------- | -------------------------------- | -------------------------------- |
| **Alt+R**   | Flip A/B of the selected segment | Flip A/B of the selected segment |

The shortcut can be changed in the WME keyboard shortcuts dialog (**WME Reverse Segment**). Changes are saved in `localStorage` under the key `wme-reverse-segment`.

## License

[MIT](LICENSE)

## Development

Linting uses the shared [WazeDev ESLint config](https://github.com/WazeDev/Eslint-Config), the same as the GitHub action on pull requests and pushes to `main`. Run it locally with `./lint.sh` (requires Node.js; `./lint.sh --fix` applies automatic fixes).
