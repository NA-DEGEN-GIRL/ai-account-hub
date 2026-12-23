# Compose and check a visual brief

Use the parts that change the image. In a short request, a few sentences can be enough. Keep the user's wording and language where they matter, especially names, in-image copy and measurements.

## Working outline

| Prompt component | What to tell the model |
| --- | --- |
| Use case and destination | Choose the [closest use case](sample-prompts.md) and name the surface, such as a storefront banner, recipe card or game inventory slot. |
| Main outcome | State the visual action or the one edit the viewer should notice. |
| Input roles | Number the images in the submitted order. Specify which traits each contributes and which details belong exclusively to the base. |
| Setting and subject | Locate the focal object, describe its action and specify counts or relative scale where they matter. |
| Medium and surfaces | Name the photographic, illustrative or rendered treatment and the material cues the viewer should see. |
| Composition and lighting | Specify viewpoint, crop, visual hierarchy, direction of light, contrast, and any known palette or layout constraints. |
| Literal copy | Quote text in reading order and describe where it lives, including typographic hierarchy. |
| Protected details and exclusions | Name the important details that must survive. Limit exclusions to likely errors or explicit requirements. |

These are writing aids within `prompt`. The Hub accepts [separate execution fields](hub-controls.md). In particular, the scene can include a studio wall or a landscape while `background` controls whether output pixels should be transparent.

## Choose details that earn their place

- **Photographs.** Say when a photorealistic result matters. Describe the camera height and distance, what is in focus, the physical light source, and one or two believable material details. For a person, specify visible body extent, gaze, hand contact and pose when central to the action. Check contact points, reflections and shadows.
- **Page layouts.** Inspect the host design. Leave low-contrast space where existing copy actually sits. Allow a safe crop for narrower layouts. If type will be rendered by the application, keep it out of the bitmap. Avoid arbitrarily choosing a side or adding decorative copy.
- **Literal lettering.** Quote each string once, specify casing, punctuation, line breaks, size order, alignment and placement. For a rare name, give a letter sequence as a spelling aid and tell the model to render only the original phrase. Check every character, including accents, digits and non-Latin glyphs. Localize only requested strings and confirm that the edited lines still fit.
- **Data and instruction.** Supply labels, units, values and order from the brief. Describe arrow direction, chart baseline, legend mapping or relative scale when required. Check the finished graphic against those facts. Use native editable graphics when precise geometry or future data changes are the primary requirement.
- **Reference sets.** State the boundary of each contribution. For example, “Use Image 1 for the horizon height and camera tilt. Borrow only the dry ink texture from Image 2. The subject is the lighthouse in the brief.” Avoid importing incidental text, faces, scenery or logos. Follow the user's scope even when an example has richer styling.

## Preserve what matters across passes

For an edit, compare the target and proposed result from the same viewpoint. Mark the specific item, region or text that can change. Name the anchors that would make the result unusable if altered, such as geometry, facial proportions, package type, garment seams or a label. Reassert those anchors on each follow-up. A mask guides the change and still requires an outside-region check.

For a composite, specify the recipient scene, source object, relative scale, grounding, occlusion and which illumination should win. Inspect edges and cast shadows at full size. For a sequence, keep one approved anchor and reuse it in the same input role. Record a short shared description of silhouette, palette, line weight, texture and camera. Change only the action, crop or other intended variable between frames.

If an iteration loses a protected detail, go back to the last good image and request the smallest correction. For example, “Restore the gap between the handle and body visible in Image 2. Keep the blue glaze, profile, reflection and crop in Image 1.” The recovered detail is the only new change.

## Inspect alpha and delivery

Inspect a transparent result in a viewer that can switch between black, white and a contrasting saturated background. Check gaps inside handles, flyaway hair, fur, transparent materials and soft shadows. Look for opaque checkerboard pixels, pale fringes, lost details and detached or clipped shadows. A picture of a checkerboard does not supply a usable alpha channel.

Compare the confirmed output with its final placement. Inspect rendered size as well as full resolution. For icons, check silhouette at the smallest intended size. For a sprite sheet, verify cell count, padding, alignment and unchanged scale. For tiles, preview a repeated grid across both seams. Review each final in a set for accidental duplicates, palette drift or mismatched perspective. Report any unverified detail that affects use.
