declare namespace App {
    interface Locals {
        // Only public page loaders supply a preview. All app shells use the site card.
        preview?: { path: string; title: string; description: string; cover?: { src: string; alt: string } }
    }
}
