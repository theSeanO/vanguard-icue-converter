# Vanguard 96 profile converter

A static web page that adds the keyboard lighting in old Corsair iCUE `.cueprofile`
and `.cuefolder` exports to the Vanguard 96, keeping everything else. Unofficial;
not affiliated with Corsair.

## Deploy on Cloudflare

1. Put these files in a GitHub repository (keep the `public` folder).
2. In the Cloudflare dashboard, open Workers & Pages, create an application and
   import the repository. No build command is needed; the deploy command is
   `npx wrangler deploy`. The Worker name must match `name` in `wrangler.jsonc`.
3. Add your domain or subdomain under the Worker's domain settings.

Use a subdomain (such as `convert.example.com`) so it stays separate from the rest
of your site. Leave Rocket Loader and other script-injecting features off for it:
the security policy blocks them.

## Reading the code

Everything the page does is in `public/app.js`. The comment at the top explains the
file format, and `convert()` is the place to start.

## Safety design

- No server code and no uploads; `connect-src 'none'` blocks network requests from the page.
- Strict Content Security Policy (`public/_headers`), no third-party code.
- File and profile names are only ever shown as text, never as HTML.
- DOCTYPE/entity declarations are refused.
- Limits on file count, size, nesting depth and expansion.
- Download and zip entry names are sanitized.

The converter does not scan profiles for harmful macros or actions.
