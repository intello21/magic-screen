# Magic Screen

A pixel drawing app for the BUSY Bar. Turn the encoder to draw lines on the full 72x16 front display, switch between horizontal and vertical movement, and shake to clear the screen and start over.

## How to use

- **Encoder (turn):** Move the cursor and draw a line in the current direction (horizontal or vertical)
- **OK (press):** Switch drawing axis between horizontal and vertical
- **Start (long press):** Shake the screen and erase the entire drawing, just like flipping a classic drawing toy upside down
- **Back (press):** Exit the app

The cursor starts in the center of the screen. A colored dot marks its position and blinks briefly after each action so you can spot it among drawn lines. A status bar appears at the bottom for two seconds after each input, showing the active axis, cursor coordinates, and a reminder that OK switches the axis. It then fades away to give you the full screen for drawing.

## The status LED

The status LED pulses briefly when the app starts, and again every time you switch the drawing axis with OK, in the color of the axis you just selected: cyan for horizontal, magenta for vertical. Each switch fires a single notification, which the bar plays as about three quick pulses. The LED stays off the rest of the time, so drawing with the encoder never makes it flicker.

## Settings

- **Line color:** Color of the drawn lines (default white)
- **Show cursor:** Toggle the cursor dot on or off
- **Cursor color:** Color of the cursor dot (default red)
- **Show info line:** When enabled, the status bar auto-shows on input and auto-hides after 2 seconds. When disabled, it never appears

## Building

Requires Node 24 and [busy-cli](https://www.npmjs.com/package/@busy-app/cli).

- *npm install* to install dependencies
- *npm run build* to build the app package
- *npm run typecheck* to type-check the source
