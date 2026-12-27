# Vanguard 96 profile converter

A static web page that adds the keyboard lighting in old Corsair iCUE `.cueprofile`
and `.cuefolder` profiles to the Vanguard 96 line, keeping everything else. Unofficial and
not affiliated with Corsair.

The hosted website can be found here: https://icue96.theseano.dev/

## Reading the code

Everything the page does is in `public/app.js`. The comment at the top explains the
file format, with `convert()` being the main loop.

## Safety

- No server code and no uploads.
- Network requests from the page are blocked.
- Strict Content Security Policy (`public/_headers`), no third-party code.
- File and profile names are only ever shown as text, never as HTML.
- DOCTYPE/entity declarations are refused.
- Limits on file count, size, nesting depth and expansion.
- Download and zip entry names are sanitized.

**The converter does not scan profiles for harmful macros or actions.**
