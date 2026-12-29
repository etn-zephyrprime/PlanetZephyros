// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @dev Test-only NFT: just ownerOf/mint/transfer. (OZ ERC721 pulls in Strings -> Bytes -> MCOPY,
/// which doesn't compile for London.)
contract CCMockNFT {
    mapping(uint256 => address) private _owners;

    function mint(address to, uint256 id) external {
        require(_owners[id] == address(0), "minted");
        _owners[id] = to;
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(_owners[id] == from && msg.sender == from, "not owner");
        _owners[id] = to;
    }

    function ownerOf(uint256 id) external view returns (address) {
        address o = _owners[id];
        require(o != address(0), "nonexistent");
        return o;
    }
}

/// @dev Test-only token that, like CORE, burns on transfer(address(0)) instead of reverting.
contract CCMockZeroBurnToken is ERC20 {
    constructor() ERC20("Core", "CORE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }


    function transfer(address to, uint256 value) public override returns (bool) {
        if (to == address(0)) {
            _burn(msg.sender, value);
            return true;
        }
        return super.transfer(to, value);
    }
}

/// @dev Test-only token that skims 1% on every transfer.
contract CCMockFeeToken is ERC20 {
    constructor() ERC20("Fee", "FEE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 cut = value / 100;
            super._update(from, address(0), cut);
            value -= cut;
        }
        super._update(from, to, value);
    }
}

/// @dev Test-only plain OZ ERC20 (rejects transfer(address(0)), like CLUB). Open mint.
contract CCMockToken is ERC20 {
    constructor(string memory n, string memory s) ERC20(n, s) {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Test-only 6-decimal token (decimal scaling of USD-matched league fees).
contract CCMockToken6 is ERC20 {
    constructor() ERC20("Six", "SIX") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
