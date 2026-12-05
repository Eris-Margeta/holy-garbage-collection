# Assets

| File | Use |
|---|---|
| `hero.svg` | README banner, 1200 x 420. Carries its own background, so it reads on GitHub's light and dark themes. |
| `social-preview.svg` | Source of the repository's social preview, 1280 x 640. |
| `social-preview.png` | Rendered from the SVG; upload under Settings → General → Social preview. |

The mark is a disk-usage ring. The solid arc is what is kept. The dashed
rest of the ring is what the work left behind, swept away. The shield in the
middle is the keep rules: nothing goes that is not provably garbage.

Same palette and layout as the sibling projects,
[holy-time-is-money](https://github.com/Eris-Margeta/holy-time-is-money) and
[holy-trinity-testing](https://github.com/Eris-Margeta/holy-trinity-testing).

Render the PNG with any headless Chromium:

```sh
chromium --headless --hide-scrollbars --window-size=1280,640 \
  --screenshot=assets/social-preview.png assets/social-preview.svg
```
