// Plugin API code for colors, fills, gradients, strokes and effects.
import { resolveLeafSizing } from '../lib/fill-sizing.js';
import { JsxSource } from './jsx-source.js';

export class PaintCode extends JsxSource {
  hexToRgb(hex) {
    if (!hex || !hex.startsWith('#')) return null;
    // Valid: #rgb, #rrggbb, #rrggbbaa (alpha handled by callers)
    if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return null;
    let r, g, b;
    if (hex.length === 4) {
      r = parseInt(hex[1] + hex[1], 16) / 255;
      g = parseInt(hex[2] + hex[2], 16) / 255;
      b = parseInt(hex[3] + hex[3], 16) / 255;
    } else {
      r = parseInt(hex.slice(1, 3), 16) / 255;
      g = parseInt(hex.slice(3, 5), 16) / 255;
      b = parseInt(hex.slice(5, 7), 16) / 255;
    }
    return { r, g, b };
  }

  hexToRgbCode(hex) {
    // Support both #fff and #ffffff formats
    let r, g, b;
    if (hex.length === 4) {
      // #rgb -> #rrggbb
      r = parseInt(hex[1] + hex[1], 16) / 255;
      g = parseInt(hex[2] + hex[2], 16) / 255;
      b = parseInt(hex[3] + hex[3], 16) / 255;
    } else {
      // #rrggbb
      r = parseInt(hex.slice(1, 3), 16) / 255;
      g = parseInt(hex.slice(3, 5), 16) / 255;
      b = parseInt(hex.slice(5, 7), 16) / 255;
    }
    return `{r:${r},g:${g},b:${b}}`;
  }

  /**
   * Check if a value is a variable reference (var:name)
   */
  isVarRef(value) {
    return typeof value === 'string' && value.startsWith('var:');
  }

  /**
   * Extract variable name from var:name syntax
   */
  getVarName(value) {
    return value.slice(4); // Remove 'var:' prefix
  }

  /**
   * Generate fill code - either hex color or bound variable
   * Returns { code: string, usesVars: boolean }
   */
  generateFillCode(value, elementVar, property = 'fills') {
    // No fill at all → transparent. Lets callers default `bg` to null when
    // the user didn't ask for one, instead of forcing white.
    if (value === null || value === undefined) {
      return { code: `${elementVar}.${property} = [];`, usesVars: false };
    }
    if (this.isVarRef(value)) {
      const varName = this.getVarName(value);
      return {
        // Use lookupVar so the per-attr `var:collection:name` syntax resolves
        // even with a global --collection scope active. Falls back to vars[name].
        // Pass the requested key so unresolved names get reported instead of
        // silently rendering grey.
        code: `${elementVar}.${property} = [boundFill(lookupVar(${JSON.stringify(varName)}), ${JSON.stringify(varName)})];`,
        usesVars: true
      };
    }
    // Gradient: bg="linear-gradient(180deg, #FF0000, #00FF00)"
    if (typeof value === 'string' && /^(linear|radial|angular|diamond)-gradient\s*\(/i.test(value.trim())) {
      const paint = this.parseGradient(value);
      if (paint) {
        return { code: `${elementVar}.${property} = [${paint}];`, usesVars: false };
      }
    }
    return {
      code: `${elementVar}.${property} = [{type:'SOLID',color:${this.hexToRgbCode(value)}}];`,
      usesVars: false
    };
  }

  /**
   * Generate code that creates an image fill from a URL.
   * Uses figma.createImageAsync for remote URLs.
   * Returns code that prepends an image paint to fills.
   * scaleMode: FILL (default), FIT, CROP, TILE
   */
  generateImageFillCode(url, elementVar, scaleMode = 'FILL') {
    if (!url || typeof url !== 'string') return '';
    const mode = String(scaleMode).toUpperCase();
    const validModes = ['FILL', 'FIT', 'CROP', 'TILE'];
    const finalMode = validModes.includes(mode) ? mode : 'FILL';
    const safeName = elementVar.replace(/[^a-zA-Z0-9]/g, '');
    // Image REPLACES fills (not appends) — user expects bg-style behavior
    const bytes = this._imageData && this._imageData[url];
    const create = bytes
      ? `figma.createImage(figma.base64Decode(${JSON.stringify(bytes)}))`
      : `await figma.createImageAsync(${JSON.stringify(url)})`;
    return `
      const __img${safeName} = ${create};
      ${elementVar}.fills = [{ type: 'IMAGE', imageHash: __img${safeName}.hash, scaleMode: '${finalMode}' }];`;
  }

  /**
   * Parse a CSS-like gradient string into a Figma GradientPaint code expression.
   * Supports:
   *   linear-gradient(180deg, #FF0000, #00FF00)
   *   linear-gradient(180deg, #FF0000 0%, #00FF00 100%)
   *   radial-gradient(#FF0000, #00FF00)
   *   angular-gradient(#FF0000, #00FF00, #0000FF)
   *   diamond-gradient(#FF0000, #00FF00)
   */
  parseGradient(str) {
    const m = str.trim().match(/^(linear|radial|angular|diamond)-gradient\s*\(([\s\S]*)\)\s*$/i);
    if (!m) return null;
    const kind = m[1].toLowerCase();
    const typeMap = {
      linear: 'GRADIENT_LINEAR',
      radial: 'GRADIENT_RADIAL',
      angular: 'GRADIENT_ANGULAR',
      diamond: 'GRADIENT_DIAMOND',
    };
    const type = typeMap[kind];
    // Split top-level by commas (but not inside rgba(...))
    const parts = [];
    let depth = 0, buf = '';
    for (const ch of m[2]) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(buf.trim()); buf = ''; }
      else buf += ch;
    }
    if (buf.trim()) parts.push(buf.trim());
    if (parts.length < 2) return null;

    let angleDeg = 180; // CSS default: top to bottom
    let stopParts = parts;
    const angleMatch = parts[0].match(/^(-?\d+(?:\.\d+)?)deg$/i);
    if (angleMatch) {
      angleDeg = parseFloat(angleMatch[1]);
      stopParts = parts.slice(1);
    }
    if (stopParts.length < 2) return null;

    // Parse each stop: "#FF0000" or "#FF0000 50%" or "rgba(...) 50%"
    const stops = [];
    stopParts.forEach((sp, i) => {
      const posMatch = sp.match(/(-?\d+(?:\.\d+)?)%\s*$/);
      let pos = posMatch ? parseFloat(posMatch[1]) / 100 : i / (stopParts.length - 1);
      const colorStr = posMatch ? sp.slice(0, posMatch.index).trim() : sp.trim();
      let color;
      const rgbaMatch = colorStr.match(/^rgba?\(([^)]+)\)$/);
      if (rgbaMatch) {
        const ps = rgbaMatch[1].split(',').map(p => p.trim());
        color = {
          r: parseInt(ps[0]) / 255,
          g: parseInt(ps[1]) / 255,
          b: parseInt(ps[2]) / 255,
          a: ps.length > 3 ? parseFloat(ps[3]) : 1,
        };
      } else {
        const c = this.hexToRgb(colorStr);
        if (!c) return;
        let a = 1;
        if (colorStr.length === 9 && colorStr.startsWith('#')) {
          a = parseInt(colorStr.slice(7, 9), 16) / 255;
        }
        color = { ...c, a };
      }
      stops.push({ position: pos, color });
    });
    if (stops.length < 2) return null;

    // Compute gradientTransform from angle.
    // CSS 0deg = bottom-to-top (going up), 180deg = top-to-bottom.
    // Figma's gradientTransform's gradient line goes (0,0)->(1,0) in transformed coords.
    // For 180deg (top->bottom): want line direction = (0,1). Use rotation 90deg.
    const rad = ((angleDeg - 90) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    // Center the gradient at (0.5, 0.5) before rotating
    const tx = 0.5 - 0.5 * cos + 0.5 * sin;
    const ty = 0.5 - 0.5 * sin - 0.5 * cos;
    const transform = `[[${cos.toFixed(4)},${(-sin).toFixed(4)},${tx.toFixed(4)}],[${sin.toFixed(4)},${cos.toFixed(4)},${ty.toFixed(4)}]]`;

    const stopsCode = stops.map(s =>
      `{position:${s.position},color:{r:${s.color.r.toFixed(4)},g:${s.color.g.toFixed(4)},b:${s.color.b.toFixed(4)},a:${s.color.a}}}`
    ).join(',');
    return `{type:'${type}',gradientStops:[${stopsCode}],gradientTransform:${transform}}`;
  }

  /**
   * Parse a CSS-like shadow string into a Figma effect descriptor.
   * Accepts: "0 4px 12px rgba(0,0,0,0.1)" / "0 2px 4px #00000040" / "0 4 12 #00000019"
   * Returns: { x, y, blur, color: {r,g,b,a} } or null
   */
  parseShadowString(s) {
    if (typeof s !== 'string') return null;
    let str = s.trim();
    // Tailwind-style keyword shortcuts. Designers expect shadow="lg" to work.
    const tailwind = {
      // Tailwind sizes
      sm:   '0 1px 2px rgba(0,0,0,0.05)',
      md:   '0 4px 6px rgba(0,0,0,0.1)',
      lg:   '0 10px 15px rgba(0,0,0,0.1)',
      xl:   '0 20px 25px rgba(0,0,0,0.1)',
      '2xl':'0 25px 50px rgba(0,0,0,0.25)',
      // Descriptive aliases (designers say "soft" not "md")
      soft: '0 4px 12px rgba(0,0,0,0.08)',
      subtle: '0 2px 4px rgba(0,0,0,0.06)',
      strong: '0 16px 32px rgba(0,0,0,0.2)',
      hard: '0 8px 0 rgba(0,0,0,1)',  // brutalist offset
      glow: '0 0 24px rgba(59,130,246,0.5)',  // colored glow
      none: null,
    };
    const lookup = tailwind[str.toLowerCase()];
    if (lookup === null) return null;
    if (lookup !== undefined) str = lookup;
    // Extract color (last hex or rgba(...))
    let color = null;
    const rgbaMatch = str.match(/rgba?\(([^)]+)\)\s*$/);
    if (rgbaMatch) {
      const parts = rgbaMatch[1].split(',').map(p => p.trim());
      color = {
        r: parseInt(parts[0]) / 255,
        g: parseInt(parts[1]) / 255,
        b: parseInt(parts[2]) / 255,
        a: parts.length > 3 ? parseFloat(parts[3]) : 1,
      };
      str = str.slice(0, rgbaMatch.index).trim();
    } else {
      const hexMatch = str.match(/#[0-9a-fA-F]{3,8}\s*$/);
      if (hexMatch) {
        const hex = hexMatch[0].trim();
        const c = this.hexToRgb(hex);
        if (c) {
          let a = 1;
          if (hex.length === 9) a = parseInt(hex.slice(7, 9), 16) / 255;
          color = { ...c, a };
        }
        str = str.slice(0, hexMatch.index).trim();
      }
    }
    if (!color) color = { r: 0, g: 0, b: 0, a: 0.1 };
    const nums = str.split(/\s+/).filter(Boolean).map(n => parseFloat(n));
    if (nums.length < 2) return null;
    return { x: nums[0] || 0, y: nums[1] || 0, blur: nums[2] || 0, color };
  }

  /**
   * Generate code that sets `effects` on an element from JSX props.
   * Supported props:
   *   shadow="0 4px 12px rgba(0,0,0,0.1)"   — DROP_SHADOW
   *   innerShadow="0 2px 4px #00000040"     — INNER_SHADOW
   *   blur={4}                               — LAYER_BLUR
   *   bgBlur={8}                             — BACKGROUND_BLUR
   *   noise="mono|duo|multi"                 — NOISE grain (noiseDensity/noiseSize/noiseColor/noiseColor2/noiseOpacity)
   *   texture={true}                         — TEXTURE grain (textureSize/textureRadius/textureClip)
   *   progressiveBlur={40}                   — PROGRESSIVE blur (progressiveBlurDir=down|up|left|right)
   *   glass={true}                           — liquid GLASS (glassRefraction/glassDepth/glassRadius/glassDispersion/glassLight/glassLightAngle)
   * Multiple effects accumulate.
   */
  /**
   * Generic node-level props shared by ALL child node types (Ellipse, Rect,
   * Image — Frames handle these inline). Emits opacity, visible, rotation,
   * effects (blur/shadow/noise/…), and positioning. MUST be appended AFTER
   * appendChild (positioning needs a parent).
   *
   * Positioning: in a flex="none" (z-stack) parent, children are positioned by
   * plain x/y — setting layoutPositioning='ABSOLUTE' there THROWS (only valid in
   * auto-layout), so we set x/y directly. In an auto-layout parent, position=
   * "absolute" maps to layoutPositioning='ABSOLUTE' + x/y.
   */
  /**
   * FILL sizing for a leaf node (Rectangle / Ellipse / Image). Mirrors what a
   * Frame child does: emitted AFTER appendChild, because layoutSizing* only
   * exists once the node sits in an auto-layout parent. Before this, `w="fill"`
   * reached `resize()` as the string "fill" and the render died.
   * @param {{fillH:boolean, fillV:boolean}} sizing from resolveLeafSizing()
   */
  genLeafFillCode(sizing, varName) {
    if (!sizing || (!sizing.fillH && !sizing.fillV)) return '';
    const parts = [];
    if (sizing.fillH) parts.push(`${varName}.layoutSizingHorizontal = 'FILL';`, `globalThis.__figHugWarn(${varName}, 'H');`);
    if (sizing.fillV) parts.push(`${varName}.layoutSizingVertical = 'FILL';`, `globalThis.__figHugWarn(${varName}, 'V');`);
    return parts.join('\n        ');
  }

  genCommonNodeProps(item, varName, parentIsNone) {
    const parts = [];
    if (item.opacity !== undefined && item.opacity !== null) parts.push(`${varName}.opacity = ${Number(item.opacity)};`);
    if (item.visible === false || item.visible === 'false') parts.push(`${varName}.visible = false;`);
    if (item.rotate !== undefined) parts.push(`${varName}.rotation = ${Number(item.rotate)};`);
    const eff = this.generateEffectsCode(item, varName);
    if (eff && eff.trim()) parts.push(eff);
    const hasX = item.x !== undefined, hasY = item.y !== undefined;
    if (parentIsNone) {
      if (hasX) parts.push(`${varName}.x = ${Number(item.x)};`);
      if (hasY) parts.push(`${varName}.y = ${Number(item.y)};`);
    } else if (item.position === 'absolute' && (hasX || hasY)) {
      parts.push(`try { ${varName}.layoutPositioning = 'ABSOLUTE'; } catch (e) {}`);
      if (hasX) parts.push(`${varName}.x = ${Number(item.x)};`);
      if (hasY) parts.push(`${varName}.y = ${Number(item.y)};`);
    }
    return parts.join('\n        ');
  }

  generateEffectsCode(props, elementVar) {
    const raw = this.generateRawEffectsCode(props, elementVar);
    if (!props.effectStyle) return raw;
    // A named effect style from the file (e.g. effectStyle="shadow/resting/small").
    // Applied after raw effects so the style wins; a missing name becomes a note.
    return raw + `
        try { await ${elementVar}.setEffectStyleIdAsync((await globalThis.__figHelpers.style(${JSON.stringify(String(props.effectStyle))})).id); }
        catch (e) { globalThis.__figHelpers.note(e.message); }`;
  }

  generateRawEffectsCode(props, elementVar) {
    const effects = [];
    if (props.shadow) {
      const arr = Array.isArray(props.shadow) ? props.shadow : [props.shadow];
      for (const s of arr) {
        const e = this.parseShadowString(s);
        if (e) effects.push({ type: 'DROP_SHADOW', x: e.x, y: e.y, blur: e.blur, color: e.color });
      }
    }
    if (props.innerShadow) {
      const arr = Array.isArray(props.innerShadow) ? props.innerShadow : [props.innerShadow];
      for (const s of arr) {
        const e = this.parseShadowString(s);
        if (e) effects.push({ type: 'INNER_SHADOW', x: e.x, y: e.y, blur: e.blur, color: e.color });
      }
    }
    if (props.blur !== undefined && props.blur !== null) {
      const r = Number(props.blur);
      if (Number.isFinite(r) && r > 0) effects.push({ type: 'LAYER_BLUR', radius: r });
    }
    if (props.bgBlur !== undefined && props.bgBlur !== null) {
      const r = Number(props.bgBlur);
      if (Number.isFinite(r) && r > 0) effects.push({ type: 'BACKGROUND_BLUR', radius: r });
    }
    // Grain/noise overlay (NOISE effect). noise="mono|duo|multi" (mono default).
    //   noiseDensity={0..1} noiseSize={n} noiseColor="#hex" noiseColor2="#hex"(duo) noiseOpacity={0..1}(multi)
    if (props.noise !== undefined && props.noise !== null && props.noise !== 'false' && props.noise !== false) {
      const nv = String(props.noise).toLowerCase();
      let noiseType = 'MONOTONE';
      if (nv.startsWith('duo')) noiseType = 'DUOTONE';
      else if (nv.startsWith('multi')) noiseType = 'MULTITONE';
      const c = this.hexToRgb(props.noiseColor || '#000000') || { r: 0, g: 0, b: 0 };
      const eff = {
        type: 'NOISE', noiseType,
        density: props.noiseDensity !== undefined ? Number(props.noiseDensity) : 0.4,
        noiseSize: props.noiseSize !== undefined ? Number(props.noiseSize) : 1.5,
        color: { r: c.r, g: c.g, b: c.b, a: 1 }, visible: true,
      };
      if (noiseType === 'DUOTONE') {
        const c2 = this.hexToRgb(props.noiseColor2 || '#ffffff') || { r: 1, g: 1, b: 1 };
        eff.secondaryColor = { r: c2.r, g: c2.g, b: c2.b, a: 1 };
      } else if (noiseType === 'MULTITONE') {
        eff.opacity = props.noiseOpacity !== undefined ? Number(props.noiseOpacity) : 0.5;
      }
      effects.push({ _raw: eff });
    }
    // Paper/grain TEXTURE effect. texture={true} textureSize={n} textureRadius={n} textureClip={bool}
    if (props.texture !== undefined && props.texture !== null && props.texture !== 'false' && props.texture !== false) {
      effects.push({ _raw: {
        type: 'TEXTURE',
        noiseSize: props.textureSize !== undefined ? Number(props.textureSize) : 12,
        radius: props.textureRadius !== undefined ? Number(props.textureRadius) : 30,
        clipToShape: !(props.textureClip === 'false' || props.textureClip === false),
        visible: true,
      } });
    }
    // Progressive (gradient) blur. progressiveBlur={endRadius} progressiveBlurDir="down|up|left|right"
    if (props.progressiveBlur !== undefined && props.progressiveBlur !== null) {
      const r = Number(props.progressiveBlur);
      if (Number.isFinite(r) && r > 0) {
        const dir = String(props.progressiveBlurDir || 'down').toLowerCase();
        const O = {
          down:  { s: { x: 0.5, y: 0 }, e: { x: 0.5, y: 1 } },
          up:    { s: { x: 0.5, y: 1 }, e: { x: 0.5, y: 0 } },
          right: { s: { x: 0, y: 0.5 }, e: { x: 1, y: 0.5 } },
          left:  { s: { x: 1, y: 0.5 }, e: { x: 0, y: 0.5 } },
        };
        const o = O[dir] || O.down;
        effects.push({ _raw: {
          type: 'LAYER_BLUR', blurType: 'PROGRESSIVE', radius: r,
          startRadius: props.progressiveBlurStart !== undefined ? Number(props.progressiveBlurStart) : 0,
          startOffset: o.s, endOffset: o.e, visible: true,
        } });
      }
    }
    // Liquid GLASS effect. glass={true} glassRefraction/glassDepth/glassRadius/glassDispersion/glassLight/glassLightAngle
    if (props.glass !== undefined && props.glass !== null && props.glass !== 'false' && props.glass !== false) {
      // Defaults tuned for Apple-style "Liquid Glass": clear (low radius) with
      // strong edge lensing (high depth) + chromatic dispersion. For a frosted
      // look instead, pass a high glassRadius (e.g. 30) and lower glassDepth.
      effects.push({ _raw: {
        type: 'GLASS', visible: true,
        refraction: props.glassRefraction !== undefined ? Number(props.glassRefraction) : 0.95,
        depth: props.glassDepth !== undefined ? Number(props.glassDepth) : 50,
        radius: props.glassRadius !== undefined ? Number(props.glassRadius) : 6,
        dispersion: props.glassDispersion !== undefined ? Number(props.glassDispersion) : 0.4,
        lightIntensity: props.glassLight !== undefined ? Number(props.glassLight) : 0.7,
        lightAngle: props.glassLightAngle !== undefined ? Number(props.glassLightAngle) : 130,
      } });
    }
    if (effects.length === 0) return '';
    const figmaEffects = effects.map(e => {
      if (e._raw) return JSON.stringify(e._raw);
      if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') {
        return `{type:'${e.type}',color:{r:${e.color.r},g:${e.color.g},b:${e.color.b},a:${e.color.a}},offset:{x:${e.x},y:${e.y}},radius:${e.blur},spread:0,visible:true,blendMode:'NORMAL'}`;
      }
      return `{type:'${e.type}',radius:${e.radius},visible:true}`;
    });
    return `${elementVar}.effects = [${figmaEffects.join(',')}];`;
  }

  /**
   * Generate stroke code - either hex color or bound variable
   */
  /**
   * tint="#hex" or tint="var:name" on an <Instance>: recolor the vector
   * strokes and fills inside it (icon components). Without it an agent had to
   * walk the instance in eval to color an icon per state.
   */
  generateTintCode(value, elementVar) {
    const paint = this.isVarRef(value)
      ? `(await (async () => { try { const v = await globalThis.__figHelpers.variable(${JSON.stringify(this.getVarName(value))}); return figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }, 'color', v); } catch (e) { globalThis.__figHelpers.note(e.message); return null; } })())`
      : `({ type: 'SOLID', color: ${this.hexToRgbCode(value)} })`;
    return `{
          const __tint = ${paint};
          if (__tint) for (const v of ${elementVar}.findAllWithCriteria({ types: ['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'LINE', 'ELLIPSE', 'POLYGON'] })) {
            if (Array.isArray(v.strokes) && v.strokes.length) v.strokes = [__tint];
            if (Array.isArray(v.fills) && v.fills.length) v.fills = [__tint];
          }
        }`;
  }

  generateStrokeCode(value, elementVar, strokeWidth = 1, strokeAlign = null) {
    const alignCode = strokeAlign ? ` ${elementVar}.strokeAlign = ${JSON.stringify(strokeAlign.toUpperCase())};` : '';
    if (this.isVarRef(value)) {
      const varName = this.getVarName(value);
      return {
        code: `${elementVar}.strokes = [boundFill(lookupVar(${JSON.stringify(varName)}), ${JSON.stringify(varName)})]; ${elementVar}.strokeWeight = ${strokeWidth};${alignCode}`,
        usesVars: true
      };
    } else {
      return {
        code: `${elementVar}.strokes = [{type:'SOLID',color:${this.hexToRgbCode(value)}}]; ${elementVar}.strokeWeight = ${strokeWidth};${alignCode}`,
        usesVars: false
      };
    }
  }

  // ============ Node Operations ============
}
