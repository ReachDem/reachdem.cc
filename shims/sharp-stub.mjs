// Stub sharp pour le bundle Worker : l optimisation d images est desactivee
// (images.unoptimized). Aucun binaire natif ne doit entrer dans le Worker.
export default function sharp() {
  throw new Error("sharp is not available in the Workers runtime");
}
