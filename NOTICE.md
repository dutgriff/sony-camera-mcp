# Notices

## This project

sony-camera-mcp is released under the MIT License (see `LICENSE`). It is an independent project. It is not made, endorsed or supported by Sony. Sony is not its owner, licensor, creator or developer.

## Sony Camera Remote SDK (not included)

This repository contains no part of Sony's Camera Remote SDK: no headers, libraries, sample code or documentation. Each user downloads the SDK from Sony and accepts Sony's license agreement (https://www.sony.net/CameraRemoteSDK/) before building. The build copies the SDK files it needs into `native/vendor/` and generates `native/build/sdk-enums.json` and `native/build/sdk-docs.json` from the SDK's headers and API reference on your own machine. All of these are git-ignored and must not be committed or redistributed.

**Camera warranty.** Sony's SDK license requires applications built with the SDK to explain the following to end users and get their consent: using your camera with an application built on Sony's Camera Remote SDK puts the camera outside Sony's manufacturer warranty, as separately specified by Sony for that camera. Do not use sony-camera-mcp with a camera unless you accept this.

Support for this project comes from its author, not from Sony.

Sony is a trademark or registered trademark of Sony Group Corporation or its affiliates. Mac and macOS are trademarks of Apple Inc. All other trademarks are the property of their respective owners.

## Open-source components inside Sony's SDK

Sony's SDK libraries include open-source components, among them libusb (GNU LGPL 2.1) and libssh2 (BSD-style license). Their source code and licenses are in the SDK download, in `SourceCodeOfOpenSourceSoftware/`. This repository does not redistribute them.
