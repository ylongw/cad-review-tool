# 3D CAD Review Studio (`cad-review-tool`) Rules

## UI & Interaction Design

- **Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.**
- Keep the 3D viewport as the unobstructed hero surface: float minimal translucent controls around the canvas instead of stacking bordered toolbars or prose banners.
- Prefer monochrome-first neutral surfaces (`light-dark()` with system-preference default) and reserve color strictly for semantic signals (3D pins, sketch ink, measurements, audit states, active focus).
- Surface secondary item actions on hover/focus on fine pointers while preserving `>= 44×44 px` touch targets on coarse pointers (iPad / iPhone).
- Keep the app 100% offline with zero external CDN dependencies (Python 3 stdlib + bundled `static/vendor/three/`).

## Verification

- Run `python3 -B -m unittest discover -s tests -v` and `node --check static/js/*.js` after changes.
- Restart the LaunchAgent (`launchctl kickstart -k gui/$(id -u)/com.user.cad-review-tool`) and verify live responses on `:8766`.
