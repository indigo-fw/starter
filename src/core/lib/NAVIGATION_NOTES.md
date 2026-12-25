# Public navigation configuration

The application template reads config/public-navigation.ts. Undefined primary
links and footer groups preserve the template's existing CMS/category defaults.
An explicit empty array hides that collection. A defined primary collection
owns both desktop and mobile links; it takes precedence over a saved CMS menu.
cmsMenuSlug=null bypasses the CMS menu when using template fallback links.

Items may require every named installed module. Filtering uses the generated
build inventory, removes empty footer groups and never imports optional modules.
This is presentation availability, not site policy or customer authorization.
Backend access and module dependency validation remain authoritative. Runtime
site-specific frontends can compose different configuration without changing
domain resolution or sharing customer data.

Labels use the public General translation namespace. Mark configurable label
strings with dataTranslations for extraction. Mobile local app paths receive the
UI locale prefix; external, mail and fragment links are preserved. Use ordinary
public paths or external URLs, not cms:// references, in these shared collections.
Different translated CMS slugs need deliberate project composition.

Category links, RSS, admin entry and framework footer credit are individually
configurable and remain enabled by default. Cookie settings remain available.
The template's desktop links appear at lg and its mobile trigger below lg,
keeping one visible navigation surface at tablet widths. MobileMenu's existing
default breakpoint remains sm for other consumers; the template supplies its
triggerClassName. This does not certify every mobile drawer accessibility path,
brand design, legal document or full optional-module production profile.
