# Liquid Glass UI — License & Upstream Attribution

- **Upstream Project**: [bilalgursen/liquid-glass](https://github.com/bilalgursen/liquid-glass)
- **Official Registry & Docs**: [https://liquidglass.onemorethink.dev](https://liquidglass.onemorethink.dev) (`https://liquidglass.onemorethink.dev/r/liquid-glass.json`)
- **Integration Note**: All 37 source files in `grow/ui/src/components/liquid-glass/` are integrated **verbatim** from the official registry (UTF-8 without BOM), preserving all WebGL2 shaders, optical constants, and spring physics untouched. Baijing adaptations and canvas zoom fallbacks live exclusively in `grow/ui/src/lib/liquid-glass-bridge.tsx` and `grow/ui/src/lib/glass.ts`.
- **Additional Attribution**: The `bezel` refraction mode in `glass-layer.tsx` / `engine.ts` credits Glisse ([0kzh/glisse](https://github.com/0kzh/glisse), MIT License).

---

## MIT License

Copyright (c) 2026 Bilal Abdullah Gürşen

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
