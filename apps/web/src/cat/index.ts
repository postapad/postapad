// Entry of the cat companion: the component, its command registration and its on/off switch.
export { Cat } from "./Cat";
export { registerCatCommands } from "./commands";
export { isCatEnabled, setCatEnabled, useCatEnabled } from "./enabled";
export { resetPet as resetCat } from "./pet-store";
